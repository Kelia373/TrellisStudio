//! Settings → Accounts (`provider-section.tsx` with `ProviderSettings.tsx`,
//! `CodexProviderSettings.tsx` and `AntigravityProviderSettings.tsx`): each provider's accounts
//! with their plan and usage, the row menu (make default, sign in, rename, remove), the remove
//! confirm, and the automatic switching opt-in behind its risk warning. The words are
//! `model::settings::accounts`; the dialogs are `settings_accounts_dialogs`. Only names, ids and
//! usage reach this page; nothing here reads or logs a token.

use std::collections::{BTreeMap, BTreeSet};

use model::settings::accounts::{self as rules, AccountTone, Meter, Provider, Readiness, UsageTone};
use rune::{El, TextEdit, col, row, text};
use serde_json::{Value, json};
use theme::Tokens;
use troupe_protocol::ws::{WsError, WsRequestType};
use ui::overlay::{Menu, MenuItem, ToastKind};
use ui::settings::{card, setting};
use ui::type_::sans;
use ui::{Button, ButtonSize, ButtonVariant};

use crate::State;
use crate::sync::Pending;

pub const PAGE: &str = "provider";
const MENU: &str = "account-menu";
/// `CLAUDE_USAGE_POLL_MS`, in seconds.
const USAGE_POLL: f64 = 300.0;

/// One provider's group: its snapshot, its usage reads, and what is in flight.
#[derive(Default)]
pub struct Group {
    pub snapshot: Option<Value>,
    pub usage: BTreeMap<String, Value>,
    pub loading: bool,
    pub error: Option<String>,
    pub refreshing: bool,
    pub saving_auto: bool,
    /// How many list reads went out.
    pub list_asked: u64,
    /// Chat picks the host applied, as (list reads out at the ack, chat, Account or `None`
    /// for the project): a list asked for before the ack is older than the pick and gets
    /// the pick laid over it.
    pub(crate) acked_chats: Vec<(u64, String, Option<String>)>,
}

impl Group {
    /// Records a chat pick the host applied in the snapshot (`chatAccounts`), now and over
    /// every list reply asked for before it.
    pub(crate) fn ack_chat(&mut self, session: &str, account: Option<String>) {
        self.acked_chats.retain(|(_, s, _)| s != session);
        self.acked_chats.push((self.list_asked, session.to_owned(), account));
        self.lay_acked_chats();
    }

    fn lay_acked_chats(&mut self) {
        let Some(snapshot) = self.snapshot.as_mut().and_then(Value::as_object_mut) else { return };
        let chats = snapshot.entry("chatAccounts").or_insert_with(|| json!({}));
        let Some(chats) = chats.as_object_mut() else { return };
        for (_, session, account) in &self.acked_chats {
            match account {
                Some(id) => {
                    chats.insert(session.clone(), json!(id));
                }
                None => {
                    chats.remove(session);
                }
            }
        }
    }
}

/// The account a row action is for.
#[derive(Clone, Debug, PartialEq)]
pub struct Target {
    pub provider: Provider,
    pub id: String,
    pub name: String,
}

#[derive(Default)]
pub struct AccountsUi {
    pub groups: [Group; 3],
    /// The Command Code Account list. Not one of `groups`: the CLI owns each
    /// login, so the group has its own add, sign-in and switch flow.
    pub commandcode: Group,
    /// The Command Code Account whose `cmdc login` console is open; the group
    /// polls until it is signed in.
    pub commandcode_signing_in: Option<String>,
    /// The Add account dialog's name field.
    pub commandcode_adding: Option<TextEdit>,
    pub commandcode_add_error: Option<String>,
    pub commandcode_add_busy: bool,
    /// When to read the Command Code account again while signing in.
    pub next_commandcode: Option<f64>,
    /// When to stop waiting for the browser.
    pub commandcode_deadline: Option<f64>,
    /// The Command Code row whose ⋯ menu is open.
    pub commandcode_menu: Option<String>,
    /// The Account being renamed.
    pub commandcode_renaming: Option<String>,
    pub commandcode_rename: TextEdit,
    pub commandcode_rename_error: Option<String>,
    pub commandcode_rename_busy: bool,
    /// The Account whose sign-out confirm is open.
    pub commandcode_signing_out: Option<String>,
    pub commandcode_signout_busy: bool,
    /// The Account whose remove confirm is open.
    pub commandcode_removing: Option<String>,
    pub commandcode_remove_busy: bool,
    pub menu: Option<(Provider, String)>,
    pub expanded: BTreeSet<String>,
    pub renaming: Option<Target>,
    pub rename: TextEdit,
    pub rename_error: Option<String>,
    pub rename_busy: bool,
    pub removing: Option<Target>,
    pub remove_busy: bool,
    /// The provider whose automatic switching waits for the risk warning.
    pub risk: Option<Provider>,
    pub add: Option<crate::settings_accounts_dialogs::AddFlow>,
    /// A Codex or Antigravity row's own sign-in dialog.
    pub sign_in: Option<AgentSignIn>,
    /// True only while the model settles a failed account sign-in: its refusal
    /// belongs in the sign-in dialog, not the composer's send-failure toast.
    pub auth_rejection: bool,
    next_usage: Option<f64>,
}

/// A Codex or Antigravity sign-in as the user moves through it (`CodexSignInRun`
/// and `AntigravitySignInRun`): the method pick, then the host round-trip.
#[derive(Clone, Debug, PartialEq)]
pub struct AgentSignIn {
    pub target: Target,
    /// The method running; `None` while the user picks one.
    pub method: Option<String>,
    /// The sign-in agent the host spawned, while authenticate runs.
    pub agent_id: Option<String>,
    /// Why the last attempt failed, back at the method pick.
    pub error: Option<String>,
}

impl AgentSignIn {
    pub fn new(target: Target) -> Self {
        Self { target, method: None, agent_id: None, error: None }
    }

    pub fn running(&self) -> bool {
        self.method.is_some()
    }
}

/// What an accounts reply is for.
#[derive(Clone, Debug, PartialEq)]
pub enum AccountsCall {
    /// The provider and the read's number (`Group::list_asked`).
    List(Provider, u64),
    Usage(Provider),
    Default(Target),
    AutoSwitch(Provider),
    Rename(Target),
    Remove(Target),
    Add(Provider),
    /// `start_*_account_login` for the target and picked method.
    LoginStart(Target, String),
    LinkStart(String),
    LinkFinish(String),
    Cancel(String),
    /// `set_project_*_account` from the project window's Save, for the project and the pick's
    /// revision (`ProjectAccountsUi::revision`).
    ProjectChoice(Provider, String, u64),
    /// The Command Code login list read, with its number (`Group::list_asked`).
    CommandCodeList(u64),
    /// `add_commandcode_account`, the new signed-out Account.
    CommandCodeAdd,
    /// `start_commandcode_login`, which opens the CLI's login console.
    CommandCodeLogin,
    /// `list_commandcode_usage`, the selected Account's plan and credits.
    CommandCodeUsage,
    /// `rename_commandcode_account`, Trellis's display name only.
    CommandCodeRename(String),
    /// `set_default_commandcode_account`, the Account the CLI runs on.
    CommandCodeDefault(String),
    /// `remove_commandcode_account`.
    CommandCodeRemove(String),
    /// `logout_commandcode_account`.
    CommandCodeLogout(String),
}

fn index(p: Provider) -> usize {
    match p {
        Provider::Claude => 0,
        Provider::Codex => 1,
        Provider::Antigravity => 2,
    }
}

/// An account action, as each provider's host request names it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Act {
    List,
    Usage,
    Default,
    Auto,
    Add,
    Rename,
    Remove,
}

pub(crate) fn kind(p: Provider, act: Act) -> WsRequestType {
    use WsRequestType as W;
    match (p, act) {
        (Provider::Claude, Act::List) => W::ListClaudeAccounts,
        (Provider::Claude, Act::Usage) => W::ListClaudeUsage,
        (Provider::Claude, Act::Default) => W::SetDefaultClaudeAccount,
        (Provider::Claude, Act::Auto) => W::SetClaudeAutoSwitch,
        (Provider::Claude, Act::Add) => W::AddClaudeAccount,
        (Provider::Claude, Act::Rename) => W::RenameClaudeAccount,
        (Provider::Claude, Act::Remove) => W::RemoveClaudeAccount,
        (Provider::Codex, Act::List) => W::ListCodexAccounts,
        (Provider::Codex, Act::Usage) => W::ListCodexUsage,
        (Provider::Codex, Act::Default) => W::SetDefaultCodexAccount,
        (Provider::Codex, Act::Auto) => W::SetCodexAutoSwitch,
        (Provider::Codex, Act::Add) => W::AddCodexAccount,
        (Provider::Codex, Act::Rename) => W::RenameCodexAccount,
        (Provider::Codex, Act::Remove) => W::RemoveCodexAccount,
        (Provider::Antigravity, Act::List) => W::ListAntigravityAccounts,
        (Provider::Antigravity, Act::Usage) => W::ListAntigravityUsage,
        (Provider::Antigravity, Act::Default) => W::SetDefaultAntigravityAccount,
        (Provider::Antigravity, Act::Auto) => W::SetAntigravityAutoSwitch,
        (Provider::Antigravity, Act::Add) => W::AddAntigravityAccount,
        (Provider::Antigravity, Act::Rename) => W::RenameAntigravityAccount,
        (Provider::Antigravity, Act::Remove) => W::RemoveAntigravityAccount,
    }
}

/// `CODEX_SIGN_IN_METHODS` and `ANTIGRAVITY_SIGN_IN_METHODS`.
pub(crate) fn sign_in_methods(p: Provider) -> &'static [(&'static str, &'static str)] {
    match p {
        Provider::Codex => &[("chat-gpt", "Sign in with ChatGPT"), ("chat-gpt-device-code", "Use a device code")],
        Provider::Antigravity => &[("oauth-personal", "Log in with Google"), ("oauth-business", "Log in with Gemini Enterprise")],
        Provider::Claude => &[],
    }
}

pub(crate) fn sign_in_start(p: Provider) -> Option<WsRequestType> {
    match p {
        Provider::Codex => Some(WsRequestType::StartCodexAccountLogin),
        Provider::Antigravity => Some(WsRequestType::StartAntigravityAccountLogin),
        Provider::Claude => None,
    }
}

pub(crate) fn sign_in_config_id(p: Provider) -> &'static str {
    match p {
        Provider::Codex => "acp-registry:codex-acp",
        Provider::Antigravity => "acp-registry:antigravity-acp",
        Provider::Claude => "",
    }
}

impl State {
    pub(crate) fn account_group(&self, p: Provider) -> &Group {
        &self.accounts_ui.groups[index(p)]
    }

    pub(crate) fn account_group_mut(&mut self, p: Provider) -> &mut Group {
        &mut self.accounts_ui.groups[index(p)]
    }

    /// The page opened: every group reads its accounts and usage.
    pub(crate) fn accounts_opened(&mut self) {
        // A sign-in falls back to the host catalog when this device never saved
        // the agent's launch config, so read it with the accounts.
        self.fetch_acp_catalog();
        for p in Provider::ALL {
            let unread = self.account_group(p).snapshot.is_none();
            self.account_group_mut(p).loading = unread;
            self.accounts_reload(p);
            self.accounts_usage(p, false);
        }
        let unread = self.accounts_ui.commandcode.snapshot.is_none();
        self.accounts_ui.commandcode.loading = unread;
        self.accounts_commandcode_reload();
        self.accounts_commandcode_usage(false);
        self.accounts_ui.next_usage = Some(self.now + USAGE_POLL);
    }

    fn commandcode_name(&self, account_id: &str) -> String {
        self.accounts_ui
            .commandcode
            .snapshot
            .as_ref()
            .and_then(|snap| snap["accounts"].as_array())
            .and_then(|accounts| {
                accounts
                    .iter()
                    .find(|account| account["id"] == json!(account_id))
                    .and_then(|account| account["name"].as_str())
            })
            .unwrap_or("Command Code")
            .to_owned()
    }

    /// Open the Command Code CLI's login console, then poll until signed in.
    pub(crate) fn accounts_commandcode_login(&mut self, account_id: &str) {
        self.accounts_ui.commandcode_signing_in = Some(account_id.to_owned());
        self.accounts_ui.next_commandcode = Some(self.now + 2.0);
        self.accounts_ui.commandcode_deadline = Some(self.now + 300.0);
        self.call(WsRequestType::StartCommandCodeLogin, json!({ "accountId": account_id }), Pending::Accounts(AccountsCall::CommandCodeLogin));
    }

    /// The Add account dialog: a name, then the CLI login for the new Account.
    pub(crate) fn accounts_commandcode_open_add(&mut self) {
        self.accounts_ui.commandcode_adding = Some(TextEdit::new(""));
        self.accounts_ui.commandcode_add_error = None;
    }

    pub(crate) fn accounts_commandcode_close_add(&mut self) {
        self.accounts_ui.commandcode_adding = None;
        self.accounts_ui.commandcode_add_error = None;
        self.accounts_ui.commandcode_add_busy = false;
    }

    pub(crate) fn accounts_commandcode_submit_add(&mut self) {
        if self.accounts_ui.commandcode_add_busy {
            return;
        }
        let Some(field) = &self.accounts_ui.commandcode_adding else { return };
        let name = field.text.trim().to_owned();
        if name.is_empty() {
            self.accounts_ui.commandcode_add_error = Some("Enter a name.".into());
            return;
        }
        self.accounts_ui.commandcode_add_busy = true;
        self.accounts_ui.commandcode_add_error = None;
        // `add_commandcode_account` is a ledgered command (the host replays it
        // on a reconnect), so it goes through `command`, not `call`.
        self.command(WsRequestType::AddCommandCodeAccount, json!({ "name": name }), Pending::Accounts(AccountsCall::CommandCodeAdd));
    }

    /// The selected Account's plan and credits.
    pub(crate) fn accounts_commandcode_usage(&mut self, force: bool) {
        self.accounts_ui.commandcode.refreshing = true;
        self.call(WsRequestType::ListCommandCodeUsage, json!({ "force": force }), Pending::Accounts(AccountsCall::CommandCodeUsage));
    }

    pub(crate) fn accounts_commandcode_make_default(&mut self, account_id: &str) {
        self.accounts_ui.commandcode_menu = None;
        self.call(WsRequestType::SetDefaultCommandCodeAccount, json!({ "accountId": account_id }), Pending::Accounts(AccountsCall::CommandCodeDefault(account_id.to_owned())));
    }

    pub(crate) fn accounts_commandcode_open_rename(&mut self, account_id: &str) {
        self.accounts_ui.commandcode_menu = None;
        let name = self.commandcode_name(account_id);
        self.accounts_ui.commandcode_rename = TextEdit::new(&name);
        self.accounts_ui.commandcode_rename_error = None;
        self.accounts_ui.commandcode_renaming = Some(account_id.to_owned());
    }

    pub(crate) fn accounts_commandcode_submit_rename(&mut self) {
        if self.accounts_ui.commandcode_rename_busy {
            return;
        }
        let Some(account_id) = self.accounts_ui.commandcode_renaming.clone() else { return };
        let name = self.accounts_ui.commandcode_rename.text.trim().to_owned();
        if name.is_empty() {
            self.accounts_ui.commandcode_rename_error = Some("Enter a name.".into());
            return;
        }
        self.accounts_ui.commandcode_rename_busy = true;
        self.accounts_ui.commandcode_rename_error = None;
        self.call(WsRequestType::RenameCommandCodeAccount, json!({ "accountId": account_id, "name": name }), Pending::Accounts(AccountsCall::CommandCodeRename(account_id)));
    }

    pub(crate) fn accounts_commandcode_open_signout(&mut self, account_id: &str) {
        self.accounts_ui.commandcode_menu = None;
        self.accounts_ui.commandcode_signing_out = Some(account_id.to_owned());
    }

    pub(crate) fn accounts_commandcode_confirm_signout(&mut self) {
        if self.accounts_ui.commandcode_signout_busy {
            return;
        }
        let Some(account_id) = self.accounts_ui.commandcode_signing_out.clone() else { return };
        self.accounts_ui.commandcode_signout_busy = true;
        self.call(WsRequestType::LogoutCommandCodeAccount, json!({ "accountId": account_id }), Pending::Accounts(AccountsCall::CommandCodeLogout(account_id)));
    }

    pub(crate) fn accounts_commandcode_open_remove(&mut self, account_id: &str) {
        self.accounts_ui.commandcode_menu = None;
        self.accounts_ui.commandcode_removing = Some(account_id.to_owned());
    }

    pub(crate) fn accounts_commandcode_confirm_remove(&mut self) {
        if self.accounts_ui.commandcode_remove_busy {
            return;
        }
        let Some(account_id) = self.accounts_ui.commandcode_removing.clone() else { return };
        self.accounts_ui.commandcode_remove_busy = true;
        self.call(WsRequestType::RemoveCommandCodeAccount, json!({ "accountId": account_id }), Pending::Accounts(AccountsCall::CommandCodeRemove(account_id)));
    }

    /// The Command Code login list read.
    pub(crate) fn accounts_commandcode_reload(&mut self) {
        let g = &mut self.accounts_ui.commandcode;
        g.list_asked += 1;
        let seq = g.list_asked;
        self.call(
            WsRequestType::ListCommandCodeAccounts,
            json!({}),
            Pending::Accounts(AccountsCall::CommandCodeList(seq)),
        );
    }

    pub(crate) fn accounts_reload(&mut self, p: Provider) {
        let g = self.account_group_mut(p);
        g.list_asked += 1;
        let seq = g.list_asked;
        self.call(kind(p, Act::List), json!({}), Pending::Accounts(AccountsCall::List(p, seq)));
    }

    pub(crate) fn accounts_usage(&mut self, p: Provider, force: bool) {
        self.account_group_mut(p).refreshing = true;
        self.call(kind(p, Act::Usage), json!({ "force": force }), Pending::Accounts(AccountsCall::Usage(p)));
    }

    /// The five-minute usage poll while the page shows.
    pub(crate) fn accounts_tick(&mut self, now: f64) -> Option<f64> {
        let showing = (self.overlays.is_open(crate::settings_view::APP) && self.settings_page().id == PAGE)
            || self.overlays.is_open(crate::quota_popover::KEY);
        if !showing {
            self.accounts_ui.next_usage = None;
            self.accounts_ui.next_commandcode = None;
            return None;
        }
        if self.accounts_ui.next_usage.is_some_and(|at| at <= now) {
            for p in Provider::ALL {
                self.accounts_usage(p, false);
            }
            self.accounts_commandcode_usage(false);
            self.accounts_ui.next_usage = Some(now + USAGE_POLL);
        }
        if self.accounts_ui.commandcode_signing_in.is_some() {
            if self.accounts_ui.commandcode_deadline.is_some_and(|at| at <= now) {
                self.accounts_ui.commandcode_signing_in = None;
                self.accounts_ui.next_commandcode = None;
                self.accounts_ui.commandcode_deadline = None;
            } else if self.accounts_ui.next_commandcode.is_none_or(|at| at <= now) {
                self.accounts_commandcode_reload();
                self.accounts_ui.next_commandcode = Some(now + 2.0);
            }
        } else {
            self.accounts_ui.next_commandcode = None;
        }
        match (self.accounts_ui.next_usage, self.accounts_ui.next_commandcode) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (a, b) => a.or(b),
        }
    }

    pub(crate) fn accounts_make_default(&mut self, target: Target) {
        self.accounts_ui.menu = None;
        log::info!("[settings.Accounts] {} make default", target.provider.id());
        self.call(kind(target.provider, Act::Default), json!({ "accountId": target.id }), Pending::Accounts(AccountsCall::Default(target)));
    }

    /// The switch: on asks first through the risk warning; off saves at once.
    pub(crate) fn accounts_auto_switch(&mut self, p: Provider, enabled: bool) {
        if enabled {
            self.accounts_ui.risk = Some(p);
        } else {
            self.accounts_save_auto(p, false);
        }
    }

    /// `closeWarning`.
    pub(crate) fn accounts_risk_closed(&mut self, accepted: bool) {
        let Some(p) = self.accounts_ui.risk.take() else { return };
        log::info!("[AccountGroupFooter] [accounts] {} automatic switching risk warning {}", p.id(), if accepted { "accepted" } else { "cancelled" });
        if accepted {
            self.accounts_save_auto(p, true);
        }
    }

    fn accounts_save_auto(&mut self, p: Provider, enabled: bool) {
        self.account_group_mut(p).saving_auto = true;
        self.call(kind(p, Act::Auto), json!({ "enabled": enabled }), Pending::Accounts(AccountsCall::AutoSwitch(p)));
    }

    pub(crate) fn accounts_open_rename(&mut self, target: Target) {
        self.accounts_ui.menu = None;
        self.accounts_ui.rename = TextEdit::new(&target.name);
        self.accounts_ui.rename_error = None;
        self.accounts_ui.renaming = Some(target);
    }

    pub(crate) fn accounts_submit_rename(&mut self) {
        let Some(target) = self.accounts_ui.renaming.clone() else { return };
        let name = self.accounts_ui.rename.text.trim().to_owned();
        if name.is_empty() {
            self.accounts_ui.rename_error = Some("Enter a name.".into());
            return;
        }
        self.accounts_ui.rename_busy = true;
        self.accounts_ui.rename_error = None;
        self.call(kind(target.provider, Act::Rename), json!({ "accountId": target.id, "name": name }), Pending::Accounts(AccountsCall::Rename(target)));
    }

    pub(crate) fn accounts_open_remove(&mut self, target: Target) {
        self.accounts_ui.menu = None;
        self.accounts_ui.removing = Some(target);
    }

    /// `confirmRemove`: only the account the confirm names.
    pub(crate) fn accounts_confirm_remove(&mut self) {
        let Some(target) = self.accounts_ui.removing.clone() else { return };
        if self.accounts_ui.remove_busy {
            return;
        }
        log::info!("[settings.Accounts] {} remove", target.provider.id());
        self.accounts_ui.remove_busy = true;
        self.call(kind(target.provider, Act::Remove), json!({ "accountId": target.id }), Pending::Accounts(AccountsCall::Remove(target)));
    }

    pub(crate) fn accounts_answered(&mut self, call: AccountsCall, result: Result<Option<Value>, WsError>) {
        match call {
            AccountsCall::List(p, seq) => {
                let g = self.account_group_mut(p);
                g.loading = false;
                match result {
                    Ok(Some(snapshot)) => {
                        g.snapshot = Some(snapshot);
                        // A read asked for after a pick's ack already holds it.
                        g.acked_chats.retain(|(asked, _, _)| *asked >= seq);
                        g.lay_acked_chats();
                        g.error = None;
                        // A followed host switch takes its key first, so the sync below finds
                        // the chat's agent keyed to it.
                        self.limit_listed(p, seq);
                        // A chat's own Account keys its next agent to it.
                        self.sync_own_account_chats();
                        // Only a list that arrived settles a saved pick; a failed read keeps it.
                        self.project_accounts_listed(p, seq);
                    }
                    Ok(None) => g.error = Some("The host sent no account list".into()),
                    Err(e) => {
                        log::warn!("[{}Accounts.list] {} account list failed: {}", p.id(), p.name(), e.code);
                        g.error = Some(e.message);
                    }
                }
            }
            AccountsCall::Usage(p) => {
                let g = self.account_group_mut(p);
                g.refreshing = false;
                if let Ok(Some(reply)) = result {
                    g.usage = reply["usage"].as_array().into_iter().flatten().filter_map(|u| Some((u["accountId"].as_str()?.to_owned(), u.clone()))).collect();
                }
            }
            AccountsCall::Default(target) => {
                match result {
                    Ok(_) => self.toasts.push(self.now, ToastKind::Success, format!("{} is now the default account", target.name), None),
                    Err(e) => self.toasts.push(self.now, ToastKind::Error, "Could not change the default account", Some(&e.message)),
                };
                self.accounts_reload(target.provider);
            }
            AccountsCall::AutoSwitch(p) => {
                self.account_group_mut(p).saving_auto = false;
                if let Err(e) = result {
                    self.toasts.push(self.now, ToastKind::Error, format!("Could not change automatic switching: {}", e.message), None);
                }
                self.accounts_reload(p);
            }
            AccountsCall::Rename(target) => {
                self.accounts_ui.rename_busy = false;
                match result {
                    Ok(_) => {
                        self.accounts_ui.renaming = None;
                        self.accounts_reload(target.provider);
                    }
                    Err(e) => self.accounts_ui.rename_error = Some(e.message),
                }
            }
            AccountsCall::Remove(target) => {
                self.accounts_ui.remove_busy = false;
                match result {
                    Ok(reply) => {
                        let group = self.account_group(target.provider);
                        let builtin = group.snapshot.as_ref().and_then(|v| v["accounts"].as_array()).and_then(|a| a.iter().find(|x| x["id"] == json!(target.id))).and_then(|x| x["builtin"].as_bool()).unwrap_or(false);
                        let is_default = group.snapshot.as_ref().and_then(|v| v["defaultAccountId"].as_str()).is_some_and(|id| id == target.id);
                        let clearing = target.provider == Provider::Antigravity && is_default;
                        let resetting = target.provider == Provider::Antigravity && builtin;
                        let title = if resetting {
                            format!("The built-in {} account was reset", target.provider.name())
                        } else if clearing {
                            format!("{} was cleared", target.name)
                        } else {
                            format!("{} was removed", target.name)
                        };
                        let moved = reply.as_ref().and_then(|r| r["movedProjectIds"].as_array()).map_or(0, Vec::len);
                        log::info!("[settings.Accounts] {} account removed; {moved} projects moved", target.provider.id());
                        self.accounts_ui.removing = None;
                        self.accounts_reload(target.provider);
                        self.toasts.push(self.now, ToastKind::Success, title, None);
                    }
                    Err(e) => {
                        self.toasts.push(self.now, ToastKind::Error, format!("Could not remove {}: {}", target.name, e.message), None);
                    }
                }
            }
            AccountsCall::ProjectChoice(p, project, revision) => self.project_account_saved_reply(p, &project, revision, result),
            AccountsCall::CommandCodeList(_seq) => {
                self.accounts_ui.commandcode.loading = false;
                match result {
                    Ok(Some(snapshot)) => {
                        let signing_in = self.accounts_ui.commandcode_signing_in.clone();
                        let signed_in = signing_in.as_deref().is_some_and(|id| {
                            snapshot["accounts"].as_array().is_some_and(|accounts| {
                                accounts
                                    .iter()
                                    .any(|a| a["id"] == json!(id) && a["signedIn"].as_bool() == Some(true))
                            })
                        });
                        self.accounts_ui.commandcode.snapshot = Some(snapshot);
                        self.accounts_ui.commandcode.error = None;
                        if signed_in {
                            self.accounts_ui.commandcode_signing_in = None;
                            self.accounts_ui.next_commandcode = None;
                            self.accounts_ui.commandcode_deadline = None;
                            self.accounts_commandcode_usage(true);
                        }
                    }
                    Ok(None) => self.accounts_ui.commandcode.error = Some("The host sent no account list".into()),
                    Err(e) => {
                        log::warn!("[commandcodeAccounts.list] Command Code account list failed: {}", e.code);
                        self.accounts_ui.commandcode.error = Some(e.message);
                    }
                }
            }
            AccountsCall::CommandCodeAdd => {
                self.accounts_ui.commandcode_add_busy = false;
                match result {
                    Ok(Some(account)) => {
                        self.accounts_ui.commandcode_adding = None;
                        self.accounts_ui.commandcode_add_error = None;
                        self.accounts_commandcode_reload();
                        if let Some(id) = account["id"].as_str() {
                            self.accounts_commandcode_login(id);
                        }
                    }
                    Ok(None) => self.accounts_ui.commandcode_add_error = Some("The host sent no account.".into()),
                    Err(e) => self.accounts_ui.commandcode_add_error = Some(e.message),
                }
            }
            AccountsCall::CommandCodeUsage => {
                let g = &mut self.accounts_ui.commandcode;
                g.refreshing = false;
                if let Ok(Some(reply)) = result {
                    g.usage = reply["usage"].as_array().into_iter().flatten().filter_map(|u| Some((u["accountId"].as_str()?.to_owned(), u.clone()))).collect();
                }
            }
            AccountsCall::CommandCodeLogin => {
                if let Err(e) = result {
                    self.accounts_ui.commandcode_signing_in = None;
                    self.accounts_ui.next_commandcode = None;
                    self.accounts_ui.commandcode_deadline = None;
                    self.toasts.push(self.now, ToastKind::Error, format!("Could not start Command Code sign-in: {}", e.message), None);
                }
            }
            AccountsCall::CommandCodeRename(_account) => {
                self.accounts_ui.commandcode_rename_busy = false;
                match result {
                    Ok(_) => {
                        self.accounts_ui.commandcode_renaming = None;
                        self.accounts_commandcode_reload();
                    }
                    Err(e) => self.accounts_ui.commandcode_rename_error = Some(e.message),
                }
            }
            AccountsCall::CommandCodeDefault(_account) => {
                if let Err(e) = result {
                    self.toasts.push(self.now, ToastKind::Error, format!("Could not change the default account: {}", e.message), None);
                }
                self.accounts_commandcode_reload();
            }
            AccountsCall::CommandCodeRemove(_account) => {
                self.accounts_ui.commandcode_remove_busy = false;
                match result {
                    Ok(_) => {
                        self.accounts_ui.commandcode_removing = None;
                        self.accounts_commandcode_reload();
                        self.toasts.push(self.now, ToastKind::Success, "Command Code account removed".to_string(), None);
                    }
                    Err(e) => {
                        self.toasts.push(self.now, ToastKind::Error, format!("Could not remove the account: {}", e.message), None);
                    }
                }
            }
            AccountsCall::CommandCodeLogout(_account) => {
                self.accounts_ui.commandcode_signout_busy = false;
                match result {
                    Ok(_) => {
                        self.accounts_ui.commandcode_signing_out = None;
                        self.accounts_commandcode_reload();
                        self.toasts.push(self.now, ToastKind::Success, "Signed out of Command Code".to_string(), None);
                    }
                    Err(e) => {
                        self.toasts.push(self.now, ToastKind::Error, format!("Could not sign out: {}", e.message), None);
                    }
                }
            }
            other => self.accounts_add_answered(other, result),
        }
    }

    /// The names of the projects that chose each account, in the projects list's order.
    pub(crate) fn projects_by_account(&self, p: Provider) -> BTreeMap<String, Vec<String>> {
        let mut out: BTreeMap<String, Vec<String>> = BTreeMap::new();
        let Some(map) = self.account_group(p).snapshot.as_ref().and_then(|s| s["projectAccounts"].as_object()) else { return out };
        for project in &self.projects.store.projects {
            if let Some(account) = map.get(&project.id).and_then(Value::as_str) {
                out.entry(account.to_owned()).or_default().push(project.name.clone());
            }
        }
        out
    }
}

pub(crate) fn glyph(name: &str) -> &'static rune::Icon {
    theme::icons::named(name).expect("bundled icon")
}

pub(crate) fn dot(t: &Tokens, tone: AccountTone) -> El {
    let c = &t.colors;
    let fill = match tone {
        AccountTone::Ok => c.success,
        AccountTone::Warning | AccountTone::SignedOut => c.warning,
        AccountTone::Critical => c.destructive,
        AccountTone::Waiting | AccountTone::Unknown => c.muted_foreground.alpha(0.5),
    };
    rune::el().key("dot").w(6.0).h(6.0).radius(3.0).fill(fill).a11y_hidden()
}


pub(crate) fn provider_data(p: Provider) -> ui::agent_icon::AgentIconData {
    let template = match p {
        Provider::Claude => "claude-acp",
        Provider::Codex => "codex-acp",
        Provider::Antigravity => "antigravity-acp",
    };
    ui::agent_icon::AgentIconData {
        agent_id: None,
        template_id: Some(template.to_owned()),
        name: Some(p.name().to_owned()),
        icon: None,
        definition_icon: None,
    }
}

/// `AccountAvatar`.

pub(crate) fn avatar(t: &Tokens, name: &str) -> El {
    let c = &t.colors;
    let letter: String = name.chars().next().map(|ch| ch.to_uppercase().collect()).unwrap_or_default();
    row()
        .key("avatar")
        .w(28.0)
        .h(28.0)
        .radius(14.0)
        .fill(c.muted)
        .border(1.0, c.foreground.alpha(0.1))
        .items_center()
        .justify_center()
        .child(text(letter).font(sans(11.0, 600.0, 14.0)).color(c.secondary_foreground))
        .a11y_hidden()
}

pub(crate) fn percent_color(t: &Tokens, tone: UsageTone) -> rune::Color {
    match tone {
        UsageTone::Normal => t.colors.foreground,
        UsageTone::Warning => t.colors.warning,
        UsageTone::Critical => t.colors.destructive,
    }
}

/// `UsageBar`: a 4 px track; any use above zero shows a sliver.
pub(crate) fn bar(t: &Tokens, m: &Meter) -> El {
    let c = &t.colors;
    let fill = if m.percent > 0.0 { m.percent.clamp(1.5, 100.0) } else { 0.0 };
    let ink = match rules::usage_tone(m.percent) {
        UsageTone::Normal => c.primary,
        UsageTone::Warning => c.warning,
        UsageTone::Critical => c.destructive,
    };
    row()
        .key("bar")
        .role("progressbar")
        .label(format!("{} usage", m.label))
        .w_full()
        .h(4.0)
        .radius(2.0)
        .fill(c.muted)
        .child(rune::el().key("fill").w_frac(fill as f32 / 100.0).h_full().radius(2.0).fill(ink))
}

/// `MainMeter` and the Codex and Antigravity meters: label, percent, reset, bar.
fn meter(t: &Tokens, key: String, m: &Meter, now: f64) -> El {
    let c = &t.colors;
    let tone = rules::usage_tone(m.percent);
    let label = if tone == UsageTone::Critical { format!("{} limit reached", m.label) } else { m.label.clone() };
    let mut line = row()
        .key("line")
        .w_full()
        .gap(6.0)
        .items_center()
        .child(text(label).font(sans(11.0, 500.0, 15.0)).color(if tone == UsageTone::Critical { c.destructive } else { c.secondary_foreground }).single_line().truncate().min_w(0.0).grow(1.0))
        .child(text(format!("{}%", m.percent.round() as i64)).font(sans(11.0, 600.0, 15.0)).color(percent_color(t, tone)));
    let reset_ms = m.resets_at.as_deref().and_then(crate::git_history::parse_iso);
    if let Some(reset) = rules::format_reset(reset_ms, now) {
        line = line.child(text(reset).font(sans(11.0, 400.0, 15.0)).color(c.muted_foreground));
    }
    col().key(key).w_full().gap(6.0).items_stretch().child(line).child(bar(t, m))
}

/// The ⋯ menu (`ClaudeAccountActions` and its Codex and Antigravity twins).
fn actions(s: &State, t: &'static Tokens, target: &Target, builtin: bool, is_default: bool, readiness: Readiness, layer: &mut Vec<El>) -> El {
    let open = s.accounts_ui.menu.as_ref() == Some(&(target.provider, target.id.clone()));
    let key = (target.provider, target.id.clone());
    let trigger = ui::quiet_icon_button(t, glyph("MoreHorizontal"), format!("Actions for {}", target.name), 28.0, 14.0).key("actions").on_press(move |s: &mut State| s.accounts_ui.menu = Some(key.clone()));
    let mut menu = Menu::new(format!("{MENU}-{}-{}", target.provider.id(), target.id)).width(176.0).open(open).on_close(|s: &mut State| s.accounts_ui.menu = None);
    if !is_default {
        let tg = target.clone();
        let ready = readiness == Readiness::Ready;
        let mut item = MenuItem::new("Make default").disabled(!ready).on_select(move |s: &mut State| s.accounts_make_default(tg.clone()));
        if !ready {
            item = item.shortcut("Sign in to it first");
        }
        menu = menu.item(item);
    }
    let sign = target.clone();
    menu = menu.item(MenuItem::new(if readiness == Readiness::SignedOut { "Sign in" } else { "Sign in again" }).on_select(move |s: &mut State| {
        s.accounts_ui.menu = None;
        s.accounts_sign_in(sign.clone());
    }));
    let rename = target.clone();
    menu = menu.item(MenuItem::new("Rename").on_select(move |s: &mut State| s.accounts_open_rename(rename.clone())));
    if target.provider == Provider::Antigravity || !builtin {
        let remove = target.clone();
        // The chosen default Account is cleared in place; a non-default one is
        // removed. Only Antigravity supports clearing.
        let label = if target.provider == Provider::Antigravity && is_default {
            "Clear"
        } else {
            "Remove"
        };
        menu = menu.separator().item(MenuItem::new(label).destructive().on_select(move |s: &mut State| s.accounts_open_remove(remove.clone())));
    }
    menu.build(t, layer, trigger)
}

fn small(t: &Tokens, words: String) -> El {
    text(words).font(sans(12.0, 400.0, 16.0)).color(t.colors.muted_foreground).wrap()
}

/// A Claude row's body under its name (`ClaudeAccountRow`).
fn claude_body(s: &State, t: &'static Tokens, target: &Target, usage: Option<&Value>, tone: AccountTone, projects: &[String], mut out: El) -> El {
    let (id, name) = (target.id.as_str(), target.name.as_str());
    let c = &t.colors;
    let now = crate::editor_host::epoch_ms();
    if tone == AccountTone::Waiting {
        return out.child(small(t, format!("Finish signing in to {name} in your browser…")));
    }
    if tone == AccountTone::SignedOut {
        out = out.child(small(t, "Sign in to use this account and see its limits.".into()));
        if !projects.is_empty() {
            out = out.child(small(t, format!("Chats in projects that use {name} cannot start until then.")));
        }
        return out;
    }
    let Some(u) = usage else { return out };
    match u["status"].as_str() {
        Some("error") => {
            return out.child(
                row()
                    .key("usage-error")
                    .gap(6.0)
                    .items_center()
                    .child(small(t, "Usage is not available right now.".into()))
                    .child(Button::new("Try again").variant(ButtonVariant::Link).size(ButtonSize::Xs).build(t).key("retry-usage").on_press(|s: &mut State| s.accounts_usage(Provider::Claude, true))),
            );
        }
        Some("unavailable") => return out.child(small(t, "This login has no plan limits to show.".into())),
        _ => {}
    }
    let Some(primary) = rules::claude_primary(Some(u)) else { return out.child(small(t, "No usage yet.".into())) };
    let expanded = s.accounts_ui.expanded.contains(id);
    let toggle_id = id.to_owned();
    out = out.child(meter(t, "main-meter".into(), &primary, now).role("button").focusable(true).label(format!("{} all limits for {name}", if expanded { "Hide" } else { "Show" })).on_press(move |s: &mut State| {
        if !s.accounts_ui.expanded.remove(&toggle_id) {
            s.accounts_ui.expanded.insert(toggle_id.clone());
        }
    }));
    let others = rules::claude_others(Some(u));
    if !others.is_empty() {
        let mut chips = row().key("others").gap(12.0).flex_wrap();
        for (i, o) in others.iter().enumerate() {
            let tone = rules::usage_tone(o.percent);
            let ink = if tone == UsageTone::Normal { c.secondary_foreground } else { percent_color(t, tone) };
            chips = chips.child(row().key(format!("other-{i}")).gap(6.0).child(text(o.label.clone()).font(sans(11.0, 400.0, 15.0)).color(c.muted_foreground)).child(text(format!("{}%", o.percent.round() as i64)).font(sans(11.0, 500.0, 15.0)).color(ink)));
        }
        out = out.child(chips);
    }
    if expanded {
        let mut detail = col().key("detail").w_full().gap(12.0).pl(38.0).items_stretch();
        for (i, m) in rules::claude_all(Some(u)).iter().enumerate() {
            detail = detail.child(meter(t, format!("detail-{i}"), m, now));
        }
        let mut foot = row().key("detail-foot").gap(16.0).flex_wrap();
        if !projects.is_empty() {
            foot = foot.child(small(t, format!("Used by: {}", projects.join(", "))));
        }
        foot = foot.child(small(t, rules::format_checked(u["checkedAt"].as_f64().unwrap_or(now), now)));
        out = out.child(detail.child(foot));
    }
    out
}

/// One account row.
fn account_row(s: &State, t: &'static Tokens, p: Provider, account: &Value, layer: &mut Vec<El>) -> El {
    let c = &t.colors;
    let g = s.account_group(p);
    let id = account["id"].as_str().unwrap_or_default().to_owned();
    let name = account["name"].as_str().unwrap_or_default().to_owned();
    let usage = g.usage.get(&id);
    let is_default = g.snapshot.as_ref().is_some_and(|snap| snap["defaultAccountId"] == json!(id));
    let projects = s.projects_by_account(p).remove(&id).unwrap_or_default();
    let signing = s.accounts_signing_in(&id);
    let readiness = Readiness::of(account, usage);
    let (tone, meta) = match p {
        Provider::Claude => rules::claude_status(account, usage, signing, projects.len()),
        _ => rules::other_status(account, usage, &projects),
    };
    let mut title = row().key("title").min_w(0.0).gap(6.0).items_center().child(text(name.clone()).font(sans(12.0, 500.0, 16.0)).color(c.foreground).single_line().truncate().min_w(0.0));
    if is_default && rules::shows_default_pill(&name) {
        title = title.child(text("Default").font(sans(10.0, 500.0, 12.0)).color(c.secondary_foreground).px(6.0).py(2.0).radius(4.0).fill(c.muted).key("default-pill"));
    }
    let meta_row = row().key("meta").min_w(0.0).gap(6.0).items_center().child(dot(t, tone)).child(text(meta).font(sans(11.0, 400.0, 15.0)).color(c.muted_foreground).single_line().truncate().min_w(0.0));
    let who = col().key("who").min_w(0.0).gap(4.0).child(title).child(meta_row);
    let target = Target { provider: p, id: id.clone(), name: name.clone() };
    let menu = actions(s, t, &target, account["builtin"].as_bool() == Some(true), is_default, readiness, layer);
    let line = row().key("line").w_full().gap(10.0).items_center().child(avatar(t, &name)).child(who.grow(1.0).min_w(0.0)).child(menu);
    let out = col().key(format!("{}-account-{id}", p.id())).w_full().py(14.0).gap(10.0).items_stretch().border_sides([0.0, 0.0, 1.0, 0.0], c.border.alpha(0.6)).child(line);
    if p == Provider::Claude {
        return claude_body(s, t, &target, usage, tone, &projects, out);
    }
    let now = crate::editor_host::epoch_ms();
    rules::meters(p, usage).iter().enumerate().fold(out, |out, (i, m)| out.child(meter(t, format!("meter-{i}"), m, now).pl(38.0)))
}

/// The automatic switching card, or the second-account hint (`AccountGroupFooter`).
fn footer(t: &'static Tokens, p: Provider, count: usize, auto: bool, saving: bool) -> El {
    let c = &t.colors;
    if count >= 2 {
        let switch = ui::base::Switch::new(auto).label("Switch accounts automatically").disabled(saving).build(t).key("auto-switch").on_press(move |s: &mut State| s.accounts_auto_switch(p, !auto));
        let words = format!("When a chat reaches its account's limit, move it to another signed-in account. Off by default, because {}'s terms may not allow it.", p.company());
        return card(t, &format!("{}-auto-switch-card", p.id()), vec![setting(t, &format!("{}-auto-switch", p.id()), "Switch accounts automatically", &words, Some(switch))]);
    }
    row()
        .key(format!("{}-second-account-hint", p.id()))
        .pt(12.0)
        .gap(8.0)
        .items_start()
        .child(rune::icon(glyph("KeyRound"), 12.0).color(c.muted_foreground).mt(2.0).a11y_hidden())
        .child(text("Add a second account to keep work and personal apart.").font(sans(11.0, 400.0, 17.0)).color(c.muted_foreground).wrap())
}

/// `ProviderGroupHeader` and the group under it.
fn provider_group(s: &State, t: &'static Tokens, p: Provider, layer: &mut Vec<El>) -> El {
    let c = &t.colors;
    let g = s.account_group(p);
    let failed = !g.loading && (g.error.is_some() || g.snapshot.is_none());
    let mut accounts: Vec<Value> = g.snapshot.as_ref().and_then(|snap| snap["accounts"].as_array().cloned()).unwrap_or_default();
    // The chosen Antigravity default Account leads the list.
    if p == Provider::Antigravity
        && let Some(index) = g
            .snapshot
            .as_ref()
            .and_then(|snap| snap["defaultAccountId"].as_str())
            .and_then(|id| accounts.iter().position(|a| a["id"].as_str() == Some(id)))
        && index > 0
    {
        let first = accounts.remove(index);
        accounts.insert(0, first);
    }
    let logo = row()
        .size(20.0, 20.0)
        .center()
        .radius(6.0)
        .fill(c.foreground.alpha(0.06))
        .a11y_hidden()
        .child(crate::agent_icons::view(s, t, &provider_data(p), 14.0));
    let mut head = row().key("head").w_full().min_h(28.0).gap(8.0).items_center().flex_wrap().child(logo).child(text(p.heading()).font(sans(14.0, 500.0, 20.0)).color(c.foreground).role("heading"));
    if g.snapshot.is_some() && !failed {
        head = head.child(text(rules::count_text(accounts.len())).font(sans(12.0, 400.0, 16.0)).color(c.muted_foreground).key("count"));
    }
    head = head.child(rune::el().key("spacer").grow(1.0));
    let checked = if p == Provider::Claude && !failed { rules::oldest_check(g.usage.values()) } else { None };
    let status = if g.refreshing { Some("Updating…".to_owned()) } else { checked.map(|at| rules::format_checked(at, crate::editor_host::epoch_ms())) };
    if let Some(words) = status {
        head = head.child(text(words).font(sans(11.0, 400.0, 15.0)).color(c.muted_foreground).key("checked"));
    }
    if p == Provider::Claude && !failed {
        head = head.child(ui::quiet_icon_button(t, glyph("RefreshCw"), format!("Refresh {} usage", p.heading()), 24.0, 13.0).key("refresh").disabled(g.refreshing).on_press(move |s: &mut State| s.accounts_usage(p, true)));
    }
    if !failed {
        head = head.child(Button::new("Add account").variant(ButtonVariant::Outline).size(ButtonSize::Xs).icon(glyph("Plus")).build(t).key("add-account").on_press(move |s: &mut State| s.accounts_open_add(p)));
    }
    let out = col().key(format!("{}-accounts", p.id())).role("group").label(p.heading()).w_full().gap(12.0).items_stretch().child(head);
    if g.loading {
        return out.child(text(format!("Loading {} accounts…", p.name())).font(sans(12.0, 400.0, 16.0)).color(c.muted_foreground).key("loading"));
    }
    if failed {
        let why = g.error.as_ref().map(|e| format!("{e}. ")).unwrap_or_default();
        let words = col()
            .key("words")
            .grow(1.0)
            .min_w(0.0)
            .gap(2.0)
            .child(text(format!("{} accounts are not available right now", p.name())).font(sans(12.0, 500.0, 16.0)).color(c.foreground))
            .child(text(format!("{why}Chats keep using the account they started with.")).font(sans(11.0, 400.0, 15.0)).color(c.muted_foreground).wrap());
        let retry = Button::new("Try again").variant(ButtonVariant::Outline).size(ButtonSize::Xs).icon(glyph("RotateCcw")).build(t).key("retry").on_press(move |s: &mut State| s.accounts_reload(p));
        return out.child(row().key("failed").w_full().py(16.0).gap(12.0).items_center().child(rune::icon(glyph("WifiOff"), 16.0).color(c.muted_foreground).a11y_hidden()).child(words).child(retry));
    }
    let rows = accounts.iter().fold(col().key("rows").w_full().px(16.0).radius(8.0).fill(c.card).border(1.0, c.border).items_stretch(), |rows, a| rows.child(account_row(s, t, p, a, layer)));
    let auto = g.snapshot.as_ref().and_then(|snap| snap["autoSwitch"].as_bool()).unwrap_or(false);
    out.child(rows).child(footer(t, p, accounts.len(), auto, g.saving_auto))
}

/// The Command Code group: the CLI's one local login (`CommandCodeProviderSettings`).
fn commandcode_group(s: &State, t: &'static Tokens, layer: &mut Vec<El>) -> El {
    let c = &t.colors;
    let g = &s.accounts_ui.commandcode;
    let failed = !g.loading && (g.error.is_some() || g.snapshot.is_none());
    let accounts: Vec<Value> = g.snapshot.as_ref().and_then(|snap| snap["accounts"].as_array().cloned()).unwrap_or_default();
    let icon = ui::agent_icon::AgentIconData {
        agent_id: None,
        template_id: Some("command-code-acp".to_owned()),
        name: Some("Command Code".to_owned()),
        icon: None,
        definition_icon: None,
    };
    let logo = row()
        .size(20.0, 20.0)
        .center()
        .radius(6.0)
        .fill(c.foreground.alpha(0.06))
        .a11y_hidden()
        .child(crate::agent_icons::view(s, t, &icon, 14.0));
    let mut head = row().key("head").w_full().min_h(28.0).gap(8.0).items_center().flex_wrap().child(logo).child(text("Command Code").font(sans(14.0, 500.0, 20.0)).color(c.foreground).role("heading"));
    if g.snapshot.is_some() && !failed {
        head = head.child(text(rules::count_text(accounts.len())).font(sans(12.0, 400.0, 16.0)).color(c.muted_foreground).key("count"));
    }
    let add = Button::new("Add account")
        .variant(ButtonVariant::Outline)
        .size(ButtonSize::Xs)
        .icon(glyph("Plus"))
        .build(t)
        .key("add-account")
        .on_press(|s: &mut State| s.accounts_commandcode_open_add());
    head = head.child(rune::el().key("spacer").grow(1.0)).child(add);
    let out = col().key("commandcode-accounts").role("group").label("Command Code").w_full().gap(12.0).items_stretch().child(head);
    if g.loading {
        return out.child(text("Loading Command Code account…").font(sans(12.0, 400.0, 16.0)).color(c.muted_foreground).key("loading"));
    }
    if failed {
        let why = g.error.as_ref().map(|e| format!("{e}. ")).unwrap_or_default();
        let words = col()
            .key("words")
            .grow(1.0)
            .min_w(0.0)
            .gap(2.0)
            .child(text("The Command Code account is not available right now").font(sans(12.0, 500.0, 16.0)).color(c.foreground))
            .child(text(format!("{why}Chats keep using the account they started with.")).font(sans(11.0, 400.0, 15.0)).color(c.muted_foreground).wrap());
        let retry = Button::new("Try again").variant(ButtonVariant::Outline).size(ButtonSize::Xs).icon(glyph("RotateCcw")).build(t).key("retry").on_press(|s: &mut State| s.accounts_commandcode_reload());
        return out.child(row().key("failed").w_full().py(16.0).gap(12.0).items_center().child(rune::icon(glyph("WifiOff"), 16.0).color(c.muted_foreground).a11y_hidden()).child(words).child(retry));
    }
    let rows = accounts.iter().fold(col().key("rows").w_full().px(16.0).radius(8.0).fill(c.card).border(1.0, c.border).items_stretch(), |rows, a| {
        let id = a["id"].as_str().unwrap_or_default();
        let name = a["name"].as_str().unwrap_or_default();
        let (tone, meta) = if s.accounts_ui.commandcode_signing_in.as_deref() == Some(id) {
            (AccountTone::Waiting, "Waiting for the browser…".to_owned())
        } else {
            rules::other_status(a, None, &[])
        };
        let title = text(name).font(sans(12.0, 500.0, 16.0)).color(c.foreground).single_line().truncate().min_w(0.0);
        let meta_row = row().key("meta").min_w(0.0).gap(6.0).items_center().child(dot(t, tone)).child(text(meta).font(sans(11.0, 400.0, 15.0)).color(c.muted_foreground).single_line().truncate().min_w(0.0));
        let who = col().key("who").min_w(0.0).gap(4.0).child(title).child(meta_row);
        let account_id = id.to_owned();
        let is_default = s.accounts_ui.commandcode.snapshot.as_ref().is_some_and(|snap| snap["defaultAccountId"] == json!(id));
        let signed_in = a["signedIn"].as_bool() == Some(true);
        let builtin = a["builtin"].as_bool() == Some(true);
        let open = s.accounts_ui.commandcode_menu.as_deref() == Some(id);
        let trigger = ui::quiet_icon_button(t, glyph("MoreHorizontal"), format!("Actions for {name}"), 28.0, 14.0).key(format!("commandcode-actions-{id}")).on_press({
            let account_id = account_id.clone();
            move |s: &mut State| s.accounts_ui.commandcode_menu = Some(account_id.clone())
        });
        let mut menu = Menu::new(format!("commandcode-menu-{id}"))
            .width(176.0)
            .open(open)
            .on_close(|s: &mut State| s.accounts_ui.commandcode_menu = None);
        if !is_default {
            let default_id = account_id.clone();
            let mut item = MenuItem::new("Make default").disabled(!signed_in).on_select(move |s: &mut State| s.accounts_commandcode_make_default(&default_id));
            if !signed_in {
                item = item.shortcut("Sign in to it first");
            }
            menu = menu.item(item);
        }
        let sign_id = account_id.clone();
        menu = menu.item(MenuItem::new(if signed_in { "Sign in again" } else { "Sign in" }).on_select(move |s: &mut State| s.accounts_commandcode_login(&sign_id)));
        let rename_id = account_id.clone();
        menu = menu.item(MenuItem::new("Rename").on_select(move |s: &mut State| s.accounts_commandcode_open_rename(&rename_id)));
        if signed_in {
            let out_id = account_id.clone();
            menu = menu.item(MenuItem::new("Sign out").destructive().on_select(move |s: &mut State| s.accounts_commandcode_open_signout(&out_id)));
        }
        if !builtin {
            let remove_id = account_id.clone();
            menu = menu.separator().item(MenuItem::new("Remove").destructive().on_select(move |s: &mut State| s.accounts_commandcode_open_remove(&remove_id)));
        }
        let actions = menu.build(t, layer, trigger);
        let line = row().key("line").w_full().gap(10.0).items_center().child(avatar(t, name)).child(who.grow(1.0).min_w(0.0)).child(actions);
        rows.child(col().key(format!("commandcode-account-{id}")).w_full().py(14.0).gap(10.0).items_stretch().border_sides([0.0, 0.0, 1.0, 0.0], c.border.alpha(0.6)).child(line))
    });
    let hint = row()
        .key("commandcode-hint")
        .pt(12.0)
        .gap(8.0)
        .items_start()
        .child(rune::icon(glyph("KeyRound"), 12.0).color(c.muted_foreground).mt(2.0).a11y_hidden())
        .child(text("Each Command Code account signs in through the CLI's own login window, opened on the host. The default account is the one the Command Code CLI runs on.").font(sans(11.0, 400.0, 17.0)).color(c.muted_foreground).wrap());
    out.child(rows).child(hint)
}

/// The page.
pub fn page(s: &State, t: &'static Tokens, layer: &mut Vec<El>) -> Vec<El> {
    let c = &t.colors;
    let mut out: Vec<El> = Provider::ALL.iter().map(|p| provider_group(s, t, *p, layer)).collect();
    out.push(commandcode_group(s, t, layer));
    out.push(
        row()
            .key("per-project-note")
            .mt(24.0)
            .gap(6.0)
            .items_center()
            .child(rune::icon(glyph("Info"), 12.0).color(c.muted_foreground).a11y_hidden())
            .child(text("Choose an account per project in Project settings → Accounts.").font(sans(11.0, 400.0, 15.0)).color(c.muted_foreground)),
    );
    crate::settings_accounts_dialogs::dialogs(s, t, layer);
    out
}

#[cfg(test)]
#[path = "settings_accounts_tests.rs"]
mod tests;
