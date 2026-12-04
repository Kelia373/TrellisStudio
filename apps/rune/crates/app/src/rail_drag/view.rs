use rune::{Anim, Color, El, Shadow, col};
use theme::Tokens;

use super::{
    GROUP_GAP, PROJECT_GAP, SHADOW_ALPHA, ProjectDrag, Subject, visible_projects, watch_group,
    watch_project,
};
use crate::State;

fn shift_preview(
    ids: &[String],
    dragged: &str,
    id: &str,
    target: usize,
    amount: f32,
) -> f32 {
    let Some(source) = ids.iter().position(|mine| mine == dragged) else {
        return 0.0;
    };
    let Some(row) = ids.iter().position(|mine| mine == id) else {
        return 0.0;
    };
    if row == source {
        return 0.0;
    }
    if target > source && row > source && row < target {
        -amount
    } else if target < source && row >= target && row < source {
        amount
    } else {
        0.0
    }
}

fn project_offset(s: &State, id: &str) -> f32 {
    let Some(drag) = s.rail.drag.as_ref().filter(|drag| drag.held()) else {
        return 0.0;
    };
    let Subject::Project { id: dragged, .. } = &drag.subject else {
        return 0.0;
    };
    if dragged == id {
        return drag.point[1] - drag.press[1];
    }
    let visual = visible_projects(&s.projects.store.projects, &s.projects.store.groups, drag.collapsed);
    let ids: Vec<String> = visual.iter().map(|p| p.id.clone()).collect();
    let amount = s
        .rail
        .drag_geometry
        .projects
        .get(dragged)
        .map_or(31.0, |rect| rect[3])
        + PROJECT_GAP;
    shift_preview(&ids, dragged, id, drag.target_visual, amount)
}

fn group_offset(s: &State, id: &str) -> f32 {
    let Some(drag) = s.rail.drag.as_ref().filter(|drag| drag.held()) else {
        return 0.0;
    };
    let Subject::Group { id: dragged } = &drag.subject else {
        return 0.0;
    };
    if dragged == id {
        return drag.point[1] - drag.press[1];
    }
    let ids: Vec<String> = s.projects.store.groups.iter().map(|g| g.id.clone()).collect();
    let amount = s
        .rail
        .drag_geometry
        .groups
        .get(dragged)
        .map_or(33.0, |rect| rect[3])
        + GROUP_GAP;
    shift_preview(&ids, dragged, id, drag.target_visual, amount)
}

fn shadow(y: f32, blur: f32, spread: f32, alpha: f32) -> Shadow {
    Shadow {
        y,
        blur,
        spread,
        color: Color::BLACK.alpha(alpha),
        ..Shadow::default()
    }
}

/// Wrap a project row and its chats in the unit Reorder.Item drags. The wrapper owns the
/// lift (opaque background, scale 1.02, Tailwind shadow-md) and the follow-the-pointer offset;
/// nested chat rows keep their own presses and never start this drag because the gesture handler
/// lives on the project row itself.
pub(crate) fn project_frame(
    s: &State,
    t: &'static Tokens,
    project: &str,
    children: Vec<El>,
) -> El {
    let drag = s.rail.drag.as_ref();
    let dragged = drag.is_some_and(|drag| drag.subject.is_project(project));
    let lifted = drag.is_some_and(|drag| drag.subject.is_project(project) && drag.lifted_on(project));
    let held = dragged && drag.is_some_and(ProjectDrag::held);
    let shadow_alpha = if lifted { SHADOW_ALPHA } else { 0.0 };
    let watch_id = project.to_owned();
    let mut frame = col()
        .key(format!("rail-project-drag-{project}"))
        .w_full()
        .gap(1.0)
        .radius(8.0)
        .fill(if lifted { t.colors.sidebar_background } else { Color::TRANSPARENT })
        .scale(if lifted { 1.02 } else { 1.0 })
        .box_shadow(shadow(4.0, 6.0, -1.0, shadow_alpha))
        .box_shadow(shadow(2.0, 4.0, -2.0, shadow_alpha))
        .offset(0.0, project_offset(s, project))
        .children(children)
        .on_layout_tx(move |s: &mut State, rect, tx| watch_project(s, &watch_id, rect, tx));
    if held {
        frame = frame.offset_motion(Anim::INSTANT);
    }
    if lifted {
        frame = frame.raise();
    }
    frame
}

/// Attach group-block measurement and the reorder preview to the existing group block.
pub(crate) fn group_frame(s: &State, group: &str, block: El) -> El {
    let drag = s.rail.drag.as_ref();
    let held = drag.is_some_and(|drag| drag.subject.is_group(group) && drag.held());
    let watch_id = group.to_owned();
    let mut block = block
        .offset(0.0, group_offset(s, group))
        .on_layout_tx(move |s: &mut State, rect, tx| watch_group(s, &watch_id, rect, tx));
    if held {
        block = block.offset_motion(Anim::INSTANT).raise();
    }
    block
}
