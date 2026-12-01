//! `use-composer-attachments.test.ts`, `AttachmentPreviewGroup.test.tsx` and the phone sheet's
//! tiles, against the app: picked paths, drops, pastes, chips, the viewer and Send.

use std::path::PathBuf;

use rune::{ClipboardContent, ClipboardImage};
use serde_json::{Value, json};
use ui::composer::Attachment;
use ui::composer::attach::{self, LINKED_INSTEAD, NO_EMBED, NO_IMAGES, TOO_LARGE, UNSUPPORTED};
use ui::composer::view::AttachAct;
use ui::composer::viewer::VIEWER;

use super::{Arrival, ReadFile};
use crate::State;
use crate::composer::Host;
use crate::tests::loaded;

fn chat(image: bool, embed: bool) -> (State, Host) {
    let mut s = loaded();
    s.install_new_chat("chat-1", "agent-1");
    s.chat.acp.agents.insert(
        "agent-1".into(),
        json!({ "capabilities": { "promptCapabilities": { "image": image, "embeddedContext": embed } } }),
    );
    (s, Host::Chat("chat-1".into()))
}

fn toasts(s: &State) -> Vec<String> {
    s.toasts.visible().iter().map(|t| t.title.clone()).collect()
}

fn staged(s: &State, host: &Host) -> Vec<Attachment> {
    s.draft(host).map(|d| d.attachments.clone()).unwrap_or_default()
}

/// A scratch folder for one test, removed when it ends.
struct Scratch(PathBuf);

impl Scratch {
    fn new(name: &str) -> Scratch {
        let dir = std::env::temp_dir().join(format!("troupe-attach-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("scratch dir");
        Scratch(dir)
    }

    fn file(&self, name: &str, bytes: &[u8]) -> PathBuf {
        let path = self.0.join(name);
        std::fs::write(&path, bytes).expect("scratch file");
        path
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn png(len: usize) -> Vec<u8> {
    let mut bytes = b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR\0\0\0\x01\0\0\0\x01".to_vec();
    bytes.resize(len, 0);
    bytes
}

#[test]
fn a_picked_image_goes_inline_for_an_agent_that_takes_images() {
    let dir = Scratch::new("pick-inline");
    let (mut s, host) = chat(true, true);
    let path = dir.file("shot.png", &png(64));
    s.attach_paths(&host, &[path]);
    let all = staged(&s, &host);
    let [Attachment::Image { name, mime_type, base64, .. }] = all.as_slice() else {
        panic!("one inline image: {all:?}");
    };
    assert_eq!((name.as_str(), mime_type.as_str()), ("shot.png", "image/png"));
    assert_eq!(attach::base64_bytes(base64), 64);
    assert!(toasts(&s).is_empty());
}

#[test]
fn a_picked_image_links_by_path_with_a_thumbnail_for_an_agent_without_images() {
    let dir = Scratch::new("pick-link");
    let (mut s, host) = chat(false, false);
    let path = dir.file("shot.png", &png(64));
    let code = dir.file("main.rs", b"fn main() {}");
    s.attach_paths(&host, &[path.clone(), code.clone()]);
    let attachments = staged(&s, &host);
    match &attachments[..] {
        [Attachment::FileRef { path: p, preview_url: Some(preview), app_owned_temp: false, .. }, Attachment::FileRef { path: c, preview_url: None, mime_type, .. }] => {
            assert_eq!(p, &path.to_string_lossy());
            assert!(preview.starts_with("data:image/png;base64,"));
            assert_eq!(c, &code.to_string_lossy());
            assert_eq!(mime_type, "text/x-rust");
        }
        other => panic!("two links: {other:?}"),
    }
}

#[test]
fn an_unreadable_picked_image_is_linked_instead_and_unsupported_files_are_refused() {
    let dir = Scratch::new("pick-fell");
    let (mut s, host) = chat(true, true);
    let missing = dir.0.join("gone.png");
    let zip = dir.file("a.zip", b"PK");
    s.attach_paths(&host, &[missing, zip]);
    assert!(matches!(&staged(&s, &host)[..], [Attachment::FileRef { preview_url: None, .. }]));
    assert_eq!(toasts(&s), [LINKED_INSTEAD, UNSUPPORTED]);
}

#[test]
fn a_dropped_text_file_embeds_only_for_an_agent_that_embeds() {
    let dir = Scratch::new("drop-embed");
    let notes = dir.file("notes.md", b"# hi");
    let (mut s, host) = chat(true, true);
    s.composer_attachment(&host, AttachAct::DropHover(true));
    assert!(s.draft(&host).is_some_and(|d| d.drop_active));
    s.composer_attachment(&host, AttachAct::Drop(vec![notes.clone()]));
    assert!(!s.draft(&host).is_some_and(|d| d.drop_active), "the overlay hides on the drop");
    let all = staged(&s, &host);
    let [Attachment::FileEmbed { text, size, mime_type, .. }] = all.as_slice() else { panic!("an embed") };
    assert_eq!((text.as_str(), *size, mime_type.as_str()), ("# hi", 4, "text/markdown"));

    let (mut s, host) = chat(true, false);
    s.composer_attachment(&host, AttachAct::Drop(vec![notes]));
    assert!(staged(&s, &host).is_empty());
    assert_eq!(toasts(&s), [NO_EMBED]);
}

#[test]
fn a_dropped_image_for_an_agent_without_images_links_where_it_lies() {
    let dir = Scratch::new("drop-link");
    let shot = dir.file("shot.png", &png(64));
    let (mut s, host) = chat(false, true);
    s.composer_attachment(&host, AttachAct::Drop(vec![shot.clone(), dir.0.clone()]));
    let all = staged(&s, &host);
    let [Attachment::FileRef { path, app_owned_temp: false, preview_url: Some(_), .. }] = all.as_slice() else {
        panic!("a link: {all:?}");
    };
    assert_eq!(path, &shot.to_string_lossy());
    assert_eq!(toasts(&s), [UNSUPPORTED], "a folder is not a file");
}

#[test]
fn a_pasted_image_for_an_agent_without_images_is_a_temp_file_removal_deletes() {
    let (mut s, host) = chat(false, true);
    let paste = ClipboardContent::new("").with_image(ClipboardImage::from_png(png(64)).expect("a PNG"));
    assert!(s.composer_paste(&host, &paste));
    let all = staged(&s, &host);
    let [Attachment::FileRef { path, app_owned_temp: true, name, .. }] = all.as_slice() else {
        panic!("a temp link: {all:?}");
    };
    assert_eq!(name, "pasted-image.png");
    let file = std::path::Path::new(path).to_path_buf();
    assert!(file.exists(), "the agent reads it by path");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&file).expect("the temp file").permissions().mode();
        assert_eq!(mode & 0o777, 0o600, "only its owner reads it");
    }
    assert!(file.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with("faizui-") && n.ends_with("-pasted-image.png")));
    s.composer_attachment(&host, AttachAct::Remove(0));
    assert!(staged(&s, &host).is_empty());
    assert!(!file.exists(), "removing it deletes the temp file");
}

#[test]
fn removing_a_picked_file_never_deletes_it() {
    let dir = Scratch::new("pick-keep");
    let (mut s, host) = chat(false, false);
    let code = dir.file("main.rs", b"fn main() {}");
    s.attach_paths(&host, std::slice::from_ref(&code));
    s.composer_attachment(&host, AttachAct::Remove(0));
    assert!(staged(&s, &host).is_empty());
    assert!(code.exists());
}

#[test]
fn files_read_by_bytes_follow_add_files_and_toast_each_refusal_once() {
    let (mut s, host) = chat(true, true);
    let file = |name: &str, mime: Option<&str>, size: usize| ReadFile { name: name.into(), mime: mime.map(str::to_owned), size, bytes: vec![b'a'; size.min(16)] };
    s.attach_files(
        &host,
        vec![
            file("a.png", Some("image/png"), 16),
            file("b.txt", Some("text/plain"), 16),
            file("big.png", Some("image/png"), attach::MAX_IMAGE_BYTES + 1),
            file("big.md", None, attach::MAX_EMBED_BYTES + 1),
            file("a.zip", Some("application/zip"), 4),
            file("b.zip", Some("application/zip"), 4),
        ],
    );
    let kinds: Vec<_> = staged(&s, &host)
        .iter()
        .map(|a| match a {
            Attachment::Image { .. } => "image",
            Attachment::FileRef { .. } => "ref",
            Attachment::FileEmbed { .. } => "embed",
        })
        .collect();
    assert_eq!(kinds, ["image", "embed"]);
    assert_eq!(toasts(&s), [TOO_LARGE, UNSUPPORTED]);
}

#[test]
fn the_web_refuses_an_image_for_an_agent_without_images() {
    let (mut s, host) = chat(false, true);
    s.composer.attach.no_temp_files = true;
    s.attach_files(&host, vec![ReadFile { name: "a.png".into(), mime: Some("image/png".into()), size: 4, bytes: vec![1; 4] }]);
    assert!(staged(&s, &host).is_empty());
    assert_eq!(toasts(&s), [NO_IMAGES]);
}

#[test]
fn a_page_drop_lands_in_the_composer_last_used() {
    let (mut s, host) = chat(true, true);
    s.composer.attach.last_host = Some(host.clone());
    s.draft_mut(&host);
    s.composer.attach.inbox.borrow_mut().push(Arrival {
        host: None,
        files: vec![ReadFile { name: "a.txt".into(), mime: Some("text/plain".into()), size: 2, bytes: b"hi".to_vec() }],
        failed: 1,
    });
    assert!(s.drain_attachments());
    assert_eq!(staged(&s, &host).len(), 1, "the files read still stage");
    assert_eq!(toasts(&s), [attach::READ_FAILED], "the one the browser could not read is reported");
    assert!(!s.drain_attachments(), "the inbox is empty after");
}

#[test]
fn the_launcher_stages_attachments_and_its_launch_checks_the_agent() {
    let mut s = loaded();
    let host = Host::Launcher("p-a".into());
    s.attach_files(&host, vec![ReadFile { name: "a.md".into(), mime: None, size: 2, bytes: b"hi".to_vec() }]);
    assert_eq!(staged(&s, &host).len(), 1, "the launcher's agent is checked on Send");
}

#[test]
fn a_launch_with_an_embedded_file_for_an_agent_that_embeds_nothing_keeps_the_draft() {
    let mut s = crate::tests::showing_alpha();
    s.apply(client::ws::Output::Reply { call: 7, result: Ok(None) });
    s.apply(client::ws::Output::Reply { call: 8, result: Ok(None) });
    s.composer.launching = Some(crate::launch::Launch {
        project_id: "p-a".into(),
        pane: None,
        cwd: "/w/alpha".into(),
        config_id: "cfg".into(),
        send: ui::composer::Send::Blocks {
            wire: vec![json!({ "type": "resource", "resource": { "uri": "attachment:///a.md", "mimeType": "text/markdown", "text": "hi" } })],
            display: None,
        },
    });
    s.launch_spawned(Ok(Some(json!({ "agentId": "agent-9", "capabilities": { "promptCapabilities": { "image": true } }, "authMethods": [], "hostAuthReady": false }))));
    assert!(s.composer.launching.is_none());
    assert_eq!(toasts(&s), [NO_EMBED]);
}

#[test]
fn a_tap_on_an_image_chip_opens_the_viewer_and_remove_closes_it() {
    let (mut s, host) = chat(true, true);
    s.attach_files(
        &host,
        vec![
            ReadFile { name: "a.txt".into(), mime: Some("text/plain".into()), size: 2, bytes: b"hi".to_vec() },
            ReadFile { name: "pasted-image.png".into(), mime: Some("image/png".into()), size: 4, bytes: vec![1; 4] },
        ],
    );
    s.composer_attachment(&host, AttachAct::View(0));
    assert!(!s.overlays.is_open(VIEWER), "a text file has no picture");
    s.composer_attachment(&host, AttachAct::View(1));
    assert!(s.overlays.is_open(VIEWER));
    assert_eq!(s.composer.attach.viewer, Some((host.clone(), 1)));
    s.remove_attachment(&host, 1);
    s.close_viewer();
    assert!(!s.overlays.is_open(VIEWER));
    assert_eq!(staged(&s, &host).len(), 1);
}

#[test]
fn the_hover_card_follows_the_pointer_on_its_chip() {
    let (mut s, host) = chat(true, true);
    s.attach_files(&host, vec![ReadFile { name: "a.png".into(), mime: Some("image/png".into()), size: 4, bytes: vec![1; 4] }]);
    s.composer_attachment(&host, AttachAct::Hover(0, true));
    assert_eq!(s.draft(&host).and_then(|d| d.attachment_hover), Some(0));
    s.composer_attachment(&host, AttachAct::Hover(0, false));
    assert_eq!(s.draft(&host).and_then(|d| d.attachment_hover), None);
}

#[test]
fn send_carries_the_attachments_as_react_blocks() {
    let (mut s, host) = chat(true, true);
    s.chat.loaded.insert("chat-1".into());
    s.draft_mut(&host).edit.insert("look");
    s.attach_files(
        &host,
        vec![
            ReadFile { name: "a.png".into(), mime: Some("image/png".into()), size: 3, bytes: vec![1, 2, 3] },
            ReadFile { name: "a.md".into(), mime: None, size: 2, bytes: b"hi".to_vec() },
        ],
    );
    let sent = s.sync.sent.len();
    s.composer_send(&host);
    let content: Vec<Value> = s.sync.sent[sent..]
        .iter()
        .find_map(|c| match c {
            client::ws::Command::Call { kind: troupe_protocol::ws::WsRequestType::SendPrompt, payload, .. } => payload["content"].as_array().cloned(),
            _ => None,
        })
        .expect("a prompt");
    assert_eq!(
        content,
        [
            json!({ "type": "text", "text": "look" }),
            json!({ "type": "image", "mimeType": "image/png", "data": "AQID" }),
            json!({ "type": "resource", "resource": { "uri": "attachment:///a.md", "mimeType": "text/markdown", "text": "hi" } }),
        ]
    );
    assert!(staged(&s, &host).is_empty());
}

#[test]
fn a_picked_image_past_10_mb_links_without_reading_it_whole() {
    let dir = Scratch::new("pick-big");
    let (mut s, host) = chat(true, true);
    let big = dir.file("big.bmp", &vec![0; attach::MAX_IMAGE_BYTES + 1]);
    s.attach_paths(&host, &[big]);
    assert!(matches!(&staged(&s, &host)[..], [Attachment::FileRef { preview_url: None, .. }]));
    assert_eq!(toasts(&s), [LINKED_INSTEAD]);
}
