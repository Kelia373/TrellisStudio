//! Per-region Ctrl+wheel font sizes (`useRegionFontZoom`): the chat, file explorer, code
//! editor, sidebar and terminal each keep their own size in `settings/app`.

/// The bounds every region shares, in px.
pub const MIN: f32 = 10.0;
/// The upper bound every region shares, in px.
pub const MAX: f32 = 28.0;

/// One of the five regions that zoom independently.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Region {
    Chat,
    Explorer,
    Editor,
    Sidebar,
    Terminal,
}

impl Region {
    pub const ALL: [Region; 5] =
        [Region::Chat, Region::Explorer, Region::Editor, Region::Sidebar, Region::Terminal];

    /// The `settings/app` key this region writes.
    #[must_use]
    pub fn key(self) -> &'static str {
        match self {
            Region::Chat => "chatFontSize",
            Region::Explorer => "explorerFontSize",
            Region::Editor => "editorFontSize",
            Region::Sidebar => "sidebarFontSize",
            Region::Terminal => "terminalFontSize",
        }
    }

    /// The size `Ctrl+0` restores.
    #[must_use]
    pub fn default_size(self) -> f32 {
        match self {
            Region::Chat => 14.0,
            Region::Explorer => 13.0,
            Region::Editor => 13.0,
            Region::Sidebar => 12.0,
            Region::Terminal => 14.0,
        }
    }
}

/// The five stored sizes.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RegionFonts {
    pub chat: f32,
    pub explorer: f32,
    pub editor: f32,
    pub sidebar: f32,
    pub terminal: f32,
}

impl Default for RegionFonts {
    fn default() -> Self {
        RegionFonts {
            chat: Region::Chat.default_size(),
            explorer: Region::Explorer.default_size(),
            editor: Region::Editor.default_size(),
            sidebar: Region::Sidebar.default_size(),
            terminal: Region::Terminal.default_size(),
        }
    }
}

impl RegionFonts {
    #[must_use]
    pub fn get(self, region: Region) -> f32 {
        match region {
            Region::Chat => self.chat,
            Region::Explorer => self.explorer,
            Region::Editor => self.editor,
            Region::Sidebar => self.sidebar,
            Region::Terminal => self.terminal,
        }
    }

    /// Store one region's size, rounded and clamped to [`MIN`]..=[`MAX`].
    pub fn set(&mut self, region: Region, size: f32) {
        let size = size.round().clamp(MIN, MAX);
        match region {
            Region::Chat => self.chat = size,
            Region::Explorer => self.explorer = size,
            Region::Editor => self.editor = size,
            Region::Sidebar => self.sidebar = size,
            Region::Terminal => self.terminal = size,
        }
    }

    /// The scale a region's base type ramp is multiplied by (base 14 for chat/terminal,
    /// 13 for explorer/editor, 12 for the sidebar).
    #[must_use]
    pub fn scale(self, region: Region) -> f32 {
        let base = match region {
            Region::Chat | Region::Terminal => 14.0,
            Region::Explorer | Region::Editor => 13.0,
            Region::Sidebar => 12.0,
        };
        self.get(region) / base
    }
}
