//! Windows-native implementation of the Turbo v3 fast desktop primitives.
//!
//! Pure Rust over the already-present `windows` crate (no new native runtime or
//! heavy dependency): Win32 `SetCursorPos`/`SendInput`/`SetWindowPos`/
//! `ShellExecuteW`/`EnumWindows`/clipboard/GDI capture + UI Automation shallow
//! traversal through COM (`CUIAutomation`, `ControlViewWalker`).

use std::ffi::c_void;
use std::path::Path;
use std::time::{Duration, Instant};

use windows::core::{w, PCWSTR};
use windows::Win32::Foundation::{GlobalFree, HANDLE, HGLOBAL, HWND, LPARAM, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, GetDIBits,
    ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HBITMAP, HDC,
    HGDIOBJ, SRCCOPY,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard,
    SetClipboardData,
};
use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
use windows::Win32::System::Ole::CF_UNICODETEXT;
use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, IUIAutomationElement, IUIAutomationTreeWalker,
    UIA_ButtonControlTypeId, UIA_CheckBoxControlTypeId, UIA_ComboBoxControlTypeId,
    UIA_DataItemControlTypeId, UIA_DocumentControlTypeId, UIA_EditControlTypeId,
    UIA_HyperlinkControlTypeId, UIA_ListItemControlTypeId, UIA_MenuItemControlTypeId,
    UIA_RadioButtonControlTypeId, UIA_SliderControlTypeId, UIA_SpinnerControlTypeId,
    UIA_SplitButtonControlTypeId, UIA_TabItemControlTypeId, UIA_TextControlTypeId,
    UIA_TreeItemControlTypeId,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYBD_EVENT_FLAGS,
    MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP,
    MOUSEINPUT, MOUSE_EVENT_FLAGS, VIRTUAL_KEY,
};
use windows::Win32::UI::Shell::{ShellExecuteExW, SHELLEXECUTEINFOW};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetClassNameW, GetForegroundWindow, GetSystemMetrics, GetWindowLongPtrW,
    GetWindowRect, GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible,
    PostMessageW, SetCursorPos, SetForegroundWindow, SetWindowPos, ShowWindow, GWL_EXSTYLE,
    SM_CXSCREEN, SM_CYSCREEN, SWP_NOACTIVATE, SWP_NOZORDER, SW_RESTORE, SW_SHOWNORMAL, WM_CLOSE,
    WS_EX_TOOLWINDOW,
};

use super::ops::{
    FastClickKind, FastElement, FastElementObservation, FastNativeOps, FastWindowInfo,
    FastWindowRequest, FastWindowResult, FAST_MAX_ELEMENTS,
};
use super::som::render_som_png;
use crate::comu::self_guard::is_self_name;

pub(crate) struct WindowsFastOps {
    own_pid: u32,
}

impl WindowsFastOps {
    pub(crate) fn new(own_pid: u32) -> Self {
        Self { own_pid }
    }
}

fn hwnd_from_u64(hwnd: u64) -> HWND {
    HWND(hwnd as usize as *mut c_void)
}

fn hwnd_to_u64(hwnd: HWND) -> u64 {
    hwnd.0 as usize as u64
}

fn window_title(hwnd: HWND) -> String {
    unsafe {
        let mut buf = [0u16; 512];
        let len = GetWindowTextW(hwnd, &mut buf);
        if len <= 0 {
            return String::new();
        }
        String::from_utf16_lossy(&buf[..len as usize])
    }
}

fn window_class(hwnd: HWND) -> String {
    unsafe {
        let mut buf = [0u16; 256];
        let len = GetClassNameW(hwnd, &mut buf);
        if len <= 0 {
            return String::new();
        }
        String::from_utf16_lossy(&buf[..len as usize])
    }
}

fn window_rect(hwnd: HWND) -> Option<[i32; 4]> {
    unsafe {
        let mut rect = RECT::default();
        GetWindowRect(hwnd, &mut rect).ok()?;
        Some([
            rect.left,
            rect.top,
            rect.right.saturating_sub(rect.left),
            rect.bottom.saturating_sub(rect.top),
        ])
    }
}

fn window_pid(hwnd: HWND) -> u32 {
    unsafe {
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        pid
    }
}

fn window_info_for(hwnd: HWND) -> Option<FastWindowInfo> {
    if hwnd.0.is_null() || !unsafe { IsWindow(Some(hwnd)) }.as_bool() {
        return None;
    }
    let rect = window_rect(hwnd)?;
    let fg = unsafe { GetForegroundWindow() };
    Some(FastWindowInfo {
        hwnd: hwnd_to_u64(hwnd),
        pid: window_pid(hwnd),
        title: window_title(hwnd),
        rect,
        is_foreground: fg == hwnd,
    })
}

fn ensure_not_self(own_pid: u32, hwnd: HWND) -> Result<FastWindowInfo, String> {
    if hwnd.0.is_null() || !unsafe { IsWindow(Some(hwnd)) }.as_bool() {
        return Err("target window does not exist".to_string());
    }
    let info = window_info_for(hwnd).ok_or_else(|| "target window is unavailable".to_string())?;
    let class = window_class(hwnd);
    if info.pid == own_pid
        || is_self_name(&info.title)
        || is_self_name(&class)
        || info.title.to_ascii_lowercase().contains("trellis studio")
    {
        return Err(
            "self_target_blocked: Trellis Comu cannot target Trellis's own window".to_string(),
        );
    }
    Ok(info)
}

// ── COM initialization ──────────────────────────────────────────────────────

struct ComGuard {
    uninit: bool,
}

impl ComGuard {
    fn new() -> Self {
        let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        Self { uninit: hr.is_ok() }
    }
}

impl Drop for ComGuard {
    fn drop(&mut self) {
        if self.uninit {
            unsafe { CoUninitialize() };
        }
    }
}

// ── UIA shallow traversal ───────────────────────────────────────────────────

fn control_type_name(id: i32) -> Option<&'static str> {
    let v = |c: windows::Win32::UI::Accessibility::UIA_CONTROLTYPE_ID| c.0;
    Some(match id {
        x if x == v(UIA_ButtonControlTypeId) => "Button",
        x if x == v(UIA_CheckBoxControlTypeId) => "CheckBox",
        x if x == v(UIA_ComboBoxControlTypeId) => "ComboBox",
        x if x == v(UIA_EditControlTypeId) => "Edit",
        x if x == v(UIA_HyperlinkControlTypeId) => "Hyperlink",
        x if x == v(UIA_ListItemControlTypeId) => "ListItem",
        x if x == v(UIA_MenuItemControlTypeId) => "MenuItem",
        x if x == v(UIA_RadioButtonControlTypeId) => "RadioButton",
        x if x == v(UIA_SliderControlTypeId) => "Slider",
        x if x == v(UIA_SpinnerControlTypeId) => "Spinner",
        x if x == v(UIA_SplitButtonControlTypeId) => "SplitButton",
        x if x == v(UIA_TabItemControlTypeId) => "TabItem",
        x if x == v(UIA_TreeItemControlTypeId) => "TreeItem",
        x if x == v(UIA_DataItemControlTypeId) => "DataItem",
        x if x == v(UIA_TextControlTypeId) => "Text",
        x if x == v(UIA_DocumentControlTypeId) => "Document",
        _ => return None,
    })
}

fn is_interactive_type(id: i32) -> bool {
    let v = |c: windows::Win32::UI::Accessibility::UIA_CONTROLTYPE_ID| c.0;
    matches!(
        id,
        x if x == v(UIA_ButtonControlTypeId)
            || x == v(UIA_CheckBoxControlTypeId)
            || x == v(UIA_ComboBoxControlTypeId)
            || x == v(UIA_EditControlTypeId)
            || x == v(UIA_HyperlinkControlTypeId)
            || x == v(UIA_ListItemControlTypeId)
            || x == v(UIA_MenuItemControlTypeId)
            || x == v(UIA_RadioButtonControlTypeId)
            || x == v(UIA_SliderControlTypeId)
            || x == v(UIA_SpinnerControlTypeId)
            || x == v(UIA_SplitButtonControlTypeId)
            || x == v(UIA_TabItemControlTypeId)
            || x == v(UIA_TreeItemControlTypeId)
            || x == v(UIA_DataItemControlTypeId)
    )
}

fn is_text_type(id: i32) -> bool {
    let v = |c: windows::Win32::UI::Accessibility::UIA_CONTROLTYPE_ID| c.0;
    id == v(UIA_TextControlTypeId) || id == v(UIA_DocumentControlTypeId)
}

struct WalkCtx {
    deadline: Instant,
    max_depth: usize,
    hwnd: u64,
    pid: u32,
    window_title: String,
    elements: Vec<FastElement>,
    timed_out: bool,
}

impl WalkCtx {
    fn expired(&self) -> bool {
        self.timed_out
            || Instant::now() >= self.deadline
            || self.elements.len() >= FAST_MAX_ELEMENTS
    }
}

unsafe fn collect_element(element: &IUIAutomationElement, ctx: &mut WalkCtx) {
    let Ok(control_id) = element.CurrentControlType() else {
        return;
    };
    let id = control_id.0;
    let Some(type_name) = control_type_name(id) else {
        return;
    };
    let editable = id == UIA_EditControlTypeId.0;
    if !is_interactive_type(id) && !is_text_type(id) {
        return;
    }
    let offscreen = element
        .CurrentIsOffscreen()
        .map(|v| v.as_bool())
        .unwrap_or(true);
    if offscreen {
        return;
    }
    let rect = match element.CurrentBoundingRectangle() {
        Ok(r) => r,
        Err(_) => return,
    };
    let width = rect.right.saturating_sub(rect.left);
    let height = rect.bottom.saturating_sub(rect.top);
    if width <= 0 || height <= 0 {
        return;
    }
    let name = element
        .CurrentName()
        .map(|b| b.to_string())
        .unwrap_or_default();
    let name = name.trim().to_string();
    if name.is_empty() && !editable && !is_interactive_type(id) {
        return;
    }
    let enabled = element
        .CurrentIsEnabled()
        .map(|v| v.as_bool())
        .unwrap_or(true);
    let focused = element
        .CurrentHasKeyboardFocus()
        .map(|v| v.as_bool())
        .unwrap_or(false);
    ctx.elements.push(FastElement {
        id: ctx.elements.len() + 1,
        hwnd: ctx.hwnd,
        pid: ctx.pid,
        window_title: ctx.window_title.clone(),
        control_type: type_name.to_string(),
        name,
        rect: [rect.left, rect.top, width, height],
        cx: rect.left.saturating_add(width / 2),
        cy: rect.top.saturating_add(height / 2),
        enabled,
        focused,
    });
}

unsafe fn walk_children(
    walker: &IUIAutomationTreeWalker,
    parent: &IUIAutomationElement,
    depth: usize,
    ctx: &mut WalkCtx,
) {
    if depth > ctx.max_depth || ctx.expired() {
        return;
    }
    let mut current = match walker.GetFirstChildElement(parent) {
        Ok(element) => element,
        Err(_) => return,
    };
    loop {
        if ctx.expired() {
            ctx.timed_out = Instant::now() >= ctx.deadline;
            return;
        }
        collect_element(&current, ctx);
        if depth < ctx.max_depth && !ctx.expired() {
            walk_children(walker, &current, depth + 1, ctx);
        }
        if ctx.expired() {
            ctx.timed_out = Instant::now() >= ctx.deadline;
            return;
        }
        current = match walker.GetNextSiblingElement(&current) {
            Ok(sibling) => sibling,
            Err(_) => break,
        };
    }
}

// ── Clipboard + keyboard/mouse input ────────────────────────────────────────

fn open_clipboard_retry() -> bool {
    for _ in 0..20 {
        if unsafe { OpenClipboard(None) }.is_ok() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    false
}

fn get_clipboard_text() -> Option<String> {
    if !open_clipboard_retry() {
        return None;
    }
    let result = (|| {
        if unsafe { IsClipboardFormatAvailable(CF_UNICODETEXT.0 as u32) }.is_err() {
            return None;
        }
        let handle = unsafe { GetClipboardData(CF_UNICODETEXT.0 as u32) }.ok()?;
        if handle.is_invalid() {
            return None;
        }
        let hglobal = HGLOBAL(handle.0);
        let ptr = unsafe { GlobalLock(hglobal) } as *const u16;
        if ptr.is_null() {
            return None;
        }
        let mut units = Vec::new();
        unsafe {
            let mut i = 0usize;
            while i < 1_000_000 {
                let unit = *ptr.add(i);
                if unit == 0 {
                    break;
                }
                units.push(unit);
                i += 1;
            }
            let _ = GlobalUnlock(hglobal);
        }
        Some(String::from_utf16_lossy(&units))
    })();
    unsafe {
        let _ = CloseClipboard();
    }
    result
}

fn set_clipboard_text(text: &str) -> bool {
    if !open_clipboard_retry() {
        return false;
    }
    let ok = (|| {
        if unsafe { EmptyClipboard() }.is_err() {
            return false;
        }
        let wide: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
        let hglobal = match unsafe { GlobalAlloc(GMEM_MOVEABLE, wide.len() * 2) } {
            Ok(h) if !h.is_invalid() => h,
            _ => return false,
        };
        let ptr = unsafe { GlobalLock(hglobal) } as *mut u16;
        if ptr.is_null() {
            unsafe {
                let _ = GlobalFree(Some(hglobal));
            }
            return false;
        }
        unsafe {
            std::ptr::copy_nonoverlapping(wide.as_ptr(), ptr, wide.len());
            let _ = GlobalUnlock(hglobal);
        }
        if unsafe { SetClipboardData(CF_UNICODETEXT.0 as u32, Some(HANDLE(hglobal.0))) }.is_err() {
            unsafe {
                let _ = GlobalFree(Some(hglobal));
            }
            return false;
        }
        true
    })();
    unsafe {
        let _ = CloseClipboard();
    }
    ok
}

fn clear_clipboard() {
    if !open_clipboard_retry() {
        return;
    }
    unsafe {
        let _ = EmptyClipboard();
        let _ = CloseClipboard();
    }
}

fn restore_clipboard(previous: Option<&str>) {
    match previous {
        Some(text) => {
            let _ = set_clipboard_text(text);
        }
        None => clear_clipboard(),
    }
}

const KEY_UP_FLAG: u32 = 2;
const UNICODE_FLAG: u32 = 4;

fn key_input(vk: u16, scan: u16, flags: u32) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(vk),
                wScan: scan,
                dwFlags: KEYBD_EVENT_FLAGS(flags),
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn mouse_input(flags: MOUSE_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: 0,
                dy: 0,
                mouseData: 0,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn send_inputs(inputs: &[INPUT]) -> Result<(), String> {
    if inputs.is_empty() {
        return Ok(());
    }
    let sent = unsafe { SendInput(inputs, std::mem::size_of::<INPUT>() as i32) };
    if sent as usize != inputs.len() {
        return Err(format!(
            "SendInput injected {sent} of {} events",
            inputs.len()
        ));
    }
    Ok(())
}

fn press_vks(vks: &[u16]) -> Result<(), String> {
    if vks.is_empty() {
        return Err("empty key combination".to_string());
    }
    let mut downs = Vec::with_capacity(vks.len());
    let mut ups = Vec::with_capacity(vks.len());
    for &vk in vks {
        downs.push(key_input(vk, 0, 0));
    }
    for &vk in vks.iter().rev() {
        ups.push(key_input(vk, 0, KEY_UP_FLAG));
    }
    send_inputs(&downs)?;
    send_inputs(&ups)
}

fn vk_for_name(token: &str) -> Option<u16> {
    let lower = token.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return None;
    }
    if lower.len() == 1 {
        let ch = lower.as_bytes()[0];
        if ch.is_ascii_lowercase() {
            return Some(ch.to_ascii_uppercase() as u16);
        }
        if ch.is_ascii_digit() {
            return Some(ch as u16);
        }
    }
    Some(match lower.as_str() {
        "ctrl" | "control" => 0x11,
        "shift" => 0x10,
        "alt" | "menu" => 0x12,
        "win" | "meta" | "super" | "cmd" | "command" | "windows" => 0x5B,
        "enter" | "return" => 0x0D,
        "esc" | "escape" => 0x1B,
        "tab" => 0x09,
        "space" | "spacebar" => 0x20,
        "backspace" | "back" | "bksp" => 0x08,
        "delete" | "del" => 0x2E,
        "insert" | "ins" => 0x2D,
        "home" => 0x24,
        "end" => 0x23,
        "pageup" | "pgup" | "prior" => 0x21,
        "pagedown" | "pgdn" | "next" => 0x22,
        "left" | "arrowleft" => 0x25,
        "up" | "arrowup" => 0x26,
        "right" | "arrowright" => 0x27,
        "down" | "arrowdown" => 0x28,
        "capslock" | "caps" => 0x14,
        "printscreen" | "prtsc" => 0x2C,
        "pause" => 0x13,
        "minus" | "-" => 0xBD,
        "plus" | "=" | "equal" => 0xBB,
        "comma" | "," => 0xBC,
        "period" | "." => 0xBE,
        "slash" | "/" => 0xBF,
        "backslash" | "\\" => 0xDC,
        "semicolon" | ";" => 0xBA,
        "quote" | "'" => 0xDE,
        "grave" | "`" => 0xC0,
        "bracketleft" | "[" => 0xDB,
        "bracketright" | "]" => 0xDD,
        other => {
            let rest = other.strip_prefix('f')?;
            let n: u16 = rest.parse().ok()?;
            if (1..=24).contains(&n) {
                0x70u16 + (n - 1)
            } else {
                return None;
            }
        }
    })
}

fn hotkey_to_vks(combo: &str) -> Result<Vec<u16>, String> {
    let tokens: Vec<&str> = combo
        .split('+')
        .map(str::trim)
        .filter(|token| !token.is_empty())
        .collect();
    if tokens.is_empty() {
        return Err("empty hotkey".to_string());
    }
    let mut vks = Vec::with_capacity(tokens.len());
    for token in tokens {
        let vk = vk_for_name(token)
            .ok_or_else(|| format!("unknown hotkey token `{token}` in `{combo}`"))?;
        vks.push(vk);
    }
    Ok(vks)
}

fn type_text_unicode(text: &str) -> Result<(), String> {
    let mut inputs = Vec::new();
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                inputs.push(key_input(0x0D, 0, 0));
                inputs.push(key_input(0x0D, 0, KEY_UP_FLAG));
            }
            '\n' => {
                inputs.push(key_input(0x0D, 0, 0));
                inputs.push(key_input(0x0D, 0, KEY_UP_FLAG));
            }
            '\t' => {
                inputs.push(key_input(0x09, 0, 0));
                inputs.push(key_input(0x09, 0, KEY_UP_FLAG));
            }
            ch => {
                let mut units = [0u16; 2];
                for unit in ch.encode_utf16(&mut units).iter().copied() {
                    inputs.push(key_input(0, unit, UNICODE_FLAG));
                    inputs.push(key_input(0, unit, UNICODE_FLAG | KEY_UP_FLAG));
                }
            }
        }
    }
    send_inputs(&inputs)
}

fn type_text_native(text: &str) -> Result<(), String> {
    if text.is_empty() {
        return Ok(());
    }
    // Multi-line/long text pastes reliably via a safely saved/restored
    // clipboard + Ctrl+V; short single-line text uses bulk unicode SendInput.
    if text.contains('\n') || text.chars().count() > 60 {
        let previous = get_clipboard_text();
        if set_clipboard_text(text) {
            let paste = press_vks(&[0x11, 0x56]);
            std::thread::sleep(Duration::from_millis(120));
            restore_clipboard(previous.as_deref());
            if paste.is_ok() {
                return Ok(());
            }
        } else {
            restore_clipboard(previous.as_deref());
        }
    }
    type_text_unicode(text)
}

fn click_native(x: i32, y: i32, kind: FastClickKind) -> Result<(), String> {
    unsafe {
        SetCursorPos(x, y).map_err(|e| format!("SetCursorPos failed: {e}"))?;
    }
    match kind {
        FastClickKind::Single => send_inputs(&[
            mouse_input(MOUSEEVENTF_LEFTDOWN),
            mouse_input(MOUSEEVENTF_LEFTUP),
        ]),
        FastClickKind::Double => {
            send_inputs(&[
                mouse_input(MOUSEEVENTF_LEFTDOWN),
                mouse_input(MOUSEEVENTF_LEFTUP),
            ])?;
            std::thread::sleep(Duration::from_millis(20));
            send_inputs(&[
                mouse_input(MOUSEEVENTF_LEFTDOWN),
                mouse_input(MOUSEEVENTF_LEFTUP),
            ])
        }
        FastClickKind::Right => send_inputs(&[
            mouse_input(MOUSEEVENTF_RIGHTDOWN),
            mouse_input(MOUSEEVENTF_RIGHTUP),
        ]),
    }
}

// ── GDI capture + SoM render ────────────────────────────────────────────────

struct BitmapCleanup {
    mem_dc: HDC,
    hbmp: HBITMAP,
    old: HGDIOBJ,
    screen_dc: HDC,
    screen_hwnd: Option<HWND>,
    released: bool,
}

impl Drop for BitmapCleanup {
    fn drop(&mut self) {
        unsafe {
            if !self.old.0.is_null() {
                SelectObject(self.mem_dc, self.old);
            }
            if !self.hbmp.0.is_null() {
                let _ = DeleteObject(HGDIOBJ(self.hbmp.0));
            }
            if !self.mem_dc.0.is_null() {
                let _ = DeleteDC(self.mem_dc);
            }
            if !self.released && !self.screen_dc.0.is_null() {
                ReleaseDC(self.screen_hwnd, self.screen_dc);
            }
        }
    }
}

fn capture_screen_rgba(rect: [i32; 4]) -> Result<(Vec<u8>, u32, u32), String> {
    let [x, y, width, height] = rect;
    if width <= 0 || height <= 0 {
        return Err("empty capture rectangle".to_string());
    }
    // Clamp absurd capture sizes defensively.
    let width = width.min(8_192);
    let height = height.min(8_192);
    unsafe {
        let screen_dc = GetDC(None);
        if screen_dc.0.is_null() {
            return Err("GetDC failed".to_string());
        }
        let mem_dc = CreateCompatibleDC(Some(screen_dc));
        let hbmp = CreateCompatibleBitmap(screen_dc, width, height);
        if mem_dc.0.is_null() || hbmp.0.is_null() {
            if !hbmp.0.is_null() {
                let _ = DeleteObject(HGDIOBJ(hbmp.0));
            }
            if !mem_dc.0.is_null() {
                let _ = DeleteDC(mem_dc);
            }
            ReleaseDC(None, screen_dc);
            return Err("CreateCompatibleDC/Bitmap failed".to_string());
        }
        let old = SelectObject(mem_dc, HGDIOBJ(hbmp.0));
        let cleanup = BitmapCleanup {
            mem_dc,
            hbmp,
            old,
            screen_dc,
            screen_hwnd: None,
            released: false,
        };
        if let Err(error) = BitBlt(mem_dc, 0, 0, width, height, Some(screen_dc), x, y, SRCCOPY) {
            return Err(format!("BitBlt failed: {error}"));
        }
        let mut bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                biHeight: -height,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                biSizeImage: 0,
                biXPelsPerMeter: 0,
                biYPelsPerMeter: 0,
                biClrUsed: 0,
                biClrImportant: 0,
            },
            ..Default::default()
        };
        let mut pixels = vec![0u8; (width as usize) * (height as usize) * 4];
        let lines = GetDIBits(
            mem_dc,
            hbmp,
            0,
            height as u32,
            Some(pixels.as_mut_ptr() as *mut c_void),
            &mut bmi,
            DIB_RGB_COLORS,
        );
        if lines <= 0 {
            return Err("GetDIBits failed".to_string());
        }
        // BGRA -> RGBA, opaque alpha.
        for px in pixels.as_chunks_mut::<4>().0 {
            px.swap(0, 2);
            px[3] = 255;
        }
        drop(cleanup);
        Ok((pixels, width as u32, height as u32))
    }
}

// ── FastNativeOps implementation ────────────────────────────────────────────

unsafe extern "system" fn enum_visible_windows(hwnd: HWND, lparam: LPARAM) -> windows::core::BOOL {
    let out = &mut *(lparam.0 as *mut Vec<FastWindowInfo>);
    if !IsWindowVisible(hwnd).as_bool() {
        return true.into();
    }
    let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
    if ex_style & WS_EX_TOOLWINDOW.0 != 0 {
        return true.into();
    }
    let title = window_title(hwnd);
    if title.trim().is_empty() {
        return true.into();
    }
    if let Some(info) = window_info_for(hwnd) {
        if info.rect[2] > 0 && info.rect[3] > 0 {
            out.push(info);
        }
    }
    true.into()
}

impl FastNativeOps for WindowsFastOps {
    fn list_windows(&self) -> Vec<FastWindowInfo> {
        let mut windows: Vec<FastWindowInfo> = Vec::new();
        unsafe {
            let _ = EnumWindows(
                Some(enum_visible_windows),
                LPARAM(&mut windows as *mut _ as isize),
            );
        }
        windows
    }

    fn window_info(&self, hwnd: u64) -> Option<FastWindowInfo> {
        window_info_for(hwnd_from_u64(hwnd))
    }

    fn foreground_window(&self) -> Option<FastWindowInfo> {
        let hwnd = unsafe { GetForegroundWindow() };
        if hwnd.0.is_null() {
            return None;
        }
        window_info_for(hwnd)
    }

    fn observe_elements(
        &self,
        target_hwnd: Option<u64>,
        max_depth: usize,
        deadline: Instant,
    ) -> FastElementObservation {
        let _com = ComGuard::new();
        if Instant::now() >= deadline {
            return FastElementObservation {
                timed_out: true,
                target_hwnd,
                ..FastElementObservation::default()
            };
        }
        let target = target_hwnd.or_else(|| {
            let fg = unsafe { GetForegroundWindow() };
            if fg.0.is_null() {
                None
            } else {
                Some(hwnd_to_u64(fg))
            }
        });
        let Some(target_hwnd) = target else {
            return FastElementObservation::default();
        };
        let target_info = window_info_for(hwnd_from_u64(target_hwnd));
        if let Some(info) = &target_info {
            if info.pid == self.own_pid || is_self_name(&info.title) {
                return FastElementObservation {
                    target_hwnd: Some(target_hwnd),
                    target_title: info.title.clone(),
                    ..FastElementObservation::default()
                };
            }
        } else {
            return FastElementObservation {
                timed_out: false,
                target_hwnd: Some(target_hwnd),
                ..FastElementObservation::default()
            };
        }
        let automation: IUIAutomation = match unsafe {
            CoCreateInstance(
                &CUIAutomation,
                None::<&windows::core::IUnknown>,
                CLSCTX_INPROC_SERVER,
            )
        } {
            Ok(a) => a,
            Err(_) => {
                return FastElementObservation {
                    timed_out: false,
                    target_hwnd: Some(target_hwnd),
                    target_title: target_info
                        .as_ref()
                        .map(|w| w.title.clone())
                        .unwrap_or_default(),
                    ..FastElementObservation::default()
                };
            }
        };
        let root: IUIAutomationElement =
            match unsafe { automation.ElementFromHandle(hwnd_from_u64(target_hwnd)) } {
                Ok(root) => root,
                Err(_) => {
                    return FastElementObservation {
                        timed_out: false,
                        target_hwnd: Some(target_hwnd),
                        target_title: target_info
                            .as_ref()
                            .map(|w| w.title.clone())
                            .unwrap_or_default(),
                        ..FastElementObservation::default()
                    };
                }
            };
        let walker: IUIAutomationTreeWalker = match unsafe { automation.ControlViewWalker() } {
            Ok(walker) => walker,
            Err(_) => {
                return FastElementObservation {
                    timed_out: false,
                    target_hwnd: Some(target_hwnd),
                    target_title: target_info
                        .as_ref()
                        .map(|w| w.title.clone())
                        .unwrap_or_default(),
                    ..FastElementObservation::default()
                };
            }
        };
        let info = target_info.unwrap_or(FastWindowInfo {
            hwnd: target_hwnd,
            pid: 0,
            title: String::new(),
            rect: [0, 0, 0, 0],
            is_foreground: false,
        });
        let mut ctx = WalkCtx {
            deadline,
            max_depth,
            hwnd: target_hwnd,
            pid: info.pid,
            window_title: info.title.clone(),
            elements: Vec::new(),
            timed_out: false,
        };
        unsafe { walk_children(&walker, &root, 1, &mut ctx) };
        if ctx.timed_out || Instant::now() >= deadline {
            ctx.timed_out = true;
        }
        FastElementObservation {
            elements: ctx.elements,
            timed_out: ctx.timed_out,
            target_hwnd: Some(target_hwnd),
            target_title: info.title,
        }
    }

    fn capture_som(
        &self,
        target_hwnd: Option<u64>,
        elements: &[FastElement],
        max_width: u32,
    ) -> Result<String, String> {
        let capture_rect = target_hwnd
            .and_then(|hwnd| window_info_for(hwnd_from_u64(hwnd)))
            .map(|info| info.rect)
            .filter(|rect| rect[2] > 0 && rect[3] > 0)
            .unwrap_or_else(|| unsafe {
                [
                    0,
                    0,
                    GetSystemMetrics(SM_CXSCREEN).max(1),
                    GetSystemMetrics(SM_CYSCREEN).max(1),
                ]
            });
        let (rgba, width, height) = capture_screen_rgba(capture_rect)?;
        render_som_png(&rgba, width, height, capture_rect, elements, max_width)
    }

    fn click(&self, x: i32, y: i32, kind: FastClickKind) -> Result<(), String> {
        click_native(x, y, kind)
    }

    fn type_text(&self, text: &str) -> Result<(), String> {
        type_text_native(text)
    }

    fn hotkey(&self, combo: &str) -> Result<(), String> {
        let vks = hotkey_to_vks(combo)?;
        press_vks(&vks)
    }

    fn key(&self, key: &str) -> Result<(), String> {
        let vk = vk_for_name(key).ok_or_else(|| format!("unknown key `{key}`"))?;
        press_vks(&[vk])
    }

    fn move_window(
        &self,
        hwnd: u64,
        x: i32,
        y: i32,
        width: Option<i32>,
        height: Option<i32>,
    ) -> Result<(), String> {
        let hwnd = hwnd_from_u64(hwnd);
        let info = ensure_not_self(self.own_pid, hwnd)?;
        let new_w = width.unwrap_or(info.rect[2]).max(1);
        let new_h = height.unwrap_or(info.rect[3]).max(1);
        unsafe {
            SetWindowPos(
                hwnd,
                None,
                x,
                y,
                new_w,
                new_h,
                SWP_NOZORDER | SWP_NOACTIVATE,
            )
            .map_err(|e| format!("SetWindowPos failed: {e}"))
        }
    }

    fn window_action(&self, request: &FastWindowRequest) -> Result<FastWindowResult, String> {
        match request.action.as_str() {
            "launch" => {
                let target = if let Some(aumid) = request.launch_aumid.as_deref() {
                    format!("shell:AppsFolder\\{aumid}")
                } else if let Some(path) = request.launch_path.as_deref() {
                    let lower = path.to_ascii_lowercase();
                    if lower.ends_with(".exe")
                        || lower.starts_with("shell:")
                        || lower.starts_with("ms-")
                        || lower.starts_with("http://")
                        || lower.starts_with("https://")
                        || lower.starts_with("www.")
                        || Path::new(path).exists()
                        || contains_windows_path_separator(path)
                    {
                        path.to_string()
                    } else if path.contains('!') || path.contains('.') {
                        format!("shell:AppsFolder\\{path}")
                    } else {
                        path.to_string()
                    }
                } else {
                    return Err("launch requires a path or AUMID".to_string());
                };
                let file_wide = wide_null(&target);
                let params_wide = request
                    .launch_args
                    .as_deref()
                    .map(wide_null)
                    .unwrap_or_default();
                let params_ptr = if params_wide.is_empty() {
                    PCWSTR::null()
                } else {
                    PCWSTR::from_raw(params_wide.as_ptr())
                };
                let mut exec = SHELLEXECUTEINFOW {
                    cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
                    hwnd: HWND(std::ptr::null_mut()),
                    lpVerb: w!("open"),
                    lpFile: PCWSTR::from_raw(file_wide.as_ptr()),
                    lpParameters: params_ptr,
                    lpDirectory: PCWSTR::null(),
                    nShow: SW_SHOWNORMAL.0,
                    ..Default::default()
                };
                if let Err(error) = unsafe { ShellExecuteExW(&mut exec) } {
                    return Err(format!("ShellExecuteExW failed for `{target}`: {error}"));
                }
                Ok(FastWindowResult::default())
            }
            "focus" => {
                let hwnd = request
                    .hwnd
                    .ok_or_else(|| "focus requires hwnd".to_string())?;
                let hwnd = hwnd_from_u64(hwnd);
                let info = ensure_not_self(self.own_pid, hwnd)?;
                unsafe {
                    if IsIconic(hwnd).as_bool() {
                        let _ = ShowWindow(hwnd, SW_RESTORE);
                    }
                    let _ = SetForegroundWindow(hwnd);
                    if !SetForegroundWindow(hwnd).as_bool() {
                        let fg = GetForegroundWindow();
                        let fg_tid = if fg.0.is_null() {
                            0
                        } else {
                            GetWindowThreadProcessId(fg, None)
                        };
                        let cur_tid = GetCurrentThreadId();
                        if fg_tid != 0 && fg_tid != cur_tid {
                            let _ = AttachThreadInput(cur_tid, fg_tid, true);
                        }
                        let _ = SetForegroundWindow(hwnd);
                        if fg_tid != 0 && fg_tid != cur_tid {
                            let _ = AttachThreadInput(cur_tid, fg_tid, false);
                        }
                    }
                }
                Ok(FastWindowResult {
                    hwnd: Some(info.hwnd),
                    title: Some(info.title),
                    rect: Some(info.rect),
                })
            }
            "move" => {
                let hwnd = request
                    .hwnd
                    .ok_or_else(|| "move requires hwnd".to_string())?;
                let x = request.x.ok_or_else(|| "move requires x".to_string())?;
                let y = request.y.ok_or_else(|| "move requires y".to_string())?;
                self.move_window(hwnd, x, y, request.width, request.height)?;
                let info = window_info_for(hwnd_from_u64(hwnd));
                Ok(FastWindowResult {
                    hwnd: Some(hwnd),
                    title: info.as_ref().map(|w| w.title.clone()),
                    rect: info.as_ref().map(|w| w.rect),
                })
            }
            "close" => {
                let hwnd = request
                    .hwnd
                    .ok_or_else(|| "close requires hwnd".to_string())?;
                let hwnd = hwnd_from_u64(hwnd);
                let info = ensure_not_self(self.own_pid, hwnd)?;
                unsafe {
                    PostMessageW(Some(hwnd), WM_CLOSE, WPARAM(0), LPARAM(0))
                        .map_err(|e| format!("PostMessage(WM_CLOSE) failed: {e}"))?;
                }
                Ok(FastWindowResult {
                    hwnd: Some(info.hwnd),
                    title: Some(info.title),
                    rect: Some(info.rect),
                })
            }
            other => Err(format!("unknown window action `{other}`")),
        }
    }
}

fn contains_windows_path_separator(path: &str) -> bool {
    path.contains('\\') || path.contains('/')
}

fn wide_null(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}
