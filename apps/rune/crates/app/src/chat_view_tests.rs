use ui::chat::{ColumnDrag, ColumnSide};

use super::{State, hooks};

fn drag(side: ColumnSide, travel: f32, done: bool, cancelled: bool) -> ColumnDrag {
    ColumnDrag { side, travel, cancelled, done }
}

#[test]
fn dragging_a_chat_column_edge_previews_then_commits_a_clamped_width() {
    let mut s = State::default();
    s.layout.status = model::shell_layout::Status::Ready;
    let resize = {
        let hooks = hooks(&s, None);
        hooks.resize_chat_column.expect("chat column hook")
    };

    resize(&mut s, drag(ColumnSide::Left, 0.0, false, false));
    // A centred column moves each edge by half the width change.
    resize(&mut s, drag(ColumnSide::Left, -100.0, false, false));
    assert_eq!(s.chat_column_width(), 968.0);
    assert_eq!(s.layout.record.chat_column_width, 768.0);

    resize(&mut s, drag(ColumnSide::Left, -100.0, true, false));
    assert_eq!(s.chat_column_width(), 968.0);
    assert_eq!(s.layout.record.chat_column_width, 968.0);
    assert_eq!(s.chat.column_preview, None);

    resize(&mut s, drag(ColumnSide::Right, 0.0, false, false));
    resize(&mut s, drag(ColumnSide::Right, 1_000.0, true, false));
    assert_eq!(s.layout.record.chat_column_width, 1200.0);
}

#[test]
fn a_cancelled_chat_column_drag_keeps_the_saved_width() {
    let mut s = State::default();
    s.layout.status = model::shell_layout::Status::Ready;
    let resize = {
        let hooks = hooks(&s, None);
        hooks.resize_chat_column.expect("chat column hook")
    };

    resize(&mut s, drag(ColumnSide::Right, 0.0, false, false));
    resize(&mut s, drag(ColumnSide::Right, 80.0, false, false));
    assert_eq!(s.chat_column_width(), 928.0);
    resize(&mut s, drag(ColumnSide::Right, 80.0, true, true));

    assert_eq!(s.layout.record.chat_column_width, 768.0);
    assert_eq!(s.chat_column_width(), 768.0);
    assert_eq!(s.chat.column_preview, None);
}
