//! Drag-to-reorder in the rail: transient gesture state, hit-tested drop targets, displaced-row
//! previews and the durable project/group order commit. The model is not mutated while the
//! pointer moves, so Escape or a lost release simply drops the preview and writes nothing.

use std::collections::BTreeMap;

use model::projects::{Event as ProjectEvent, Group, Project};
use rune::{Anim, Color, Drag, El, Phase, Shadow, Spring, Tx, col};
use theme::Tokens;

use crate::State;

/// Framer Motion's `PanSession` starts a reorder drag at a straight-line distance of 3 px
/// (`distanceThreshold = 3`, `>=` in the pinned package).
pub(crate) const DRAG_THRESHOLD: f32 = 3.0;
/// The React lift fallback (`DRAG_LIFT_FALLBACK_MS`). Rune has no spring-completion callback,
/// so the ordinary settle below is an estimate and this remains the backstop.
pub(crate) const LIFT_FALLBACK_SECS: f64 = 1.2;
/// How long the snap-back is given before the lift is dropped when the row remains mounted.
pub(crate) const SNAP_BACK_SECS: f64 = 0.35;
const PROJECT_GAP: f32 = 1.0;
const GROUP_GAP: f32 = 4.0;
const SHADOW_ALPHA: f32 = 0.1;

/// What a rail drag moves. A project carries the folder group it started in; a group drag
/// reorders the group blocks themselves.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Subject {
    Project { id: String, group: Option<String> },
    Group { id: String },
}

impl Subject {
    fn id(&self) -> &str {
        match self {
            Subject::Project { id, .. } | Subject::Group { id } => id,
        }
    }

    fn is_project(&self, id: &str) -> bool {
        matches!(self, Subject::Project { id: mine, .. } if mine == id)
    }

    fn is_group(&self, id: &str) -> bool {
        matches!(self, Subject::Group { id: mine } if mine == id)
    }
}

/// The lift's phase. `Armed` is a press that has not crossed the drag threshold; `Held` is
/// lifted under the pointer; `Settling` keeps the opaque row up while it returns to its slot.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Lift {
    Armed,
    Held,
    Settling { settle_at: f64, fallback_at: f64 },
}

/// Transient state for one project or group drag. The model is never mutated mid-gesture, so
/// a cancelled or rejected drop needs no restore data: nothing happened to restore.
#[derive(Clone, Debug, PartialEq)]
pub struct ProjectDrag {
    pub subject: Subject,
    pub press: [f32; 2],
    pub point: [f32; 2],
    pub moving: bool,
    /// The last pointer position is inside the rail's scroll viewport.
    pub inside: bool,
    /// For a project: its target folder group (`None`: the ungrouped Projects root).
    pub target_group: Option<String>,
    /// Insertion index in the target group/root, before removal adjustment.
    pub target_index: usize,
    /// Insertion index in the flattened visible rows, used only for the displaced-row preview.
    pub target_visual: usize,
    /// The rail density the gesture started in; a density toggle mid-drag does not retarget it.
    pub collapsed: bool,
    pub lift: Lift,
}

impl ProjectDrag {
    fn lifted_on(&self, id: &str) -> bool {
        self.subject.id() == id && !matches!(self.lift, Lift::Armed)
    }

    fn held(&self) -> bool {
        self.moving && matches!(self.lift, Lift::Held)
    }
}

/// Last-layout geometry used by hit testing. It is transient view state, never durable model
/// state; layout reports write it live so scrolling does not rebuild the view.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct DragGeometry {
    pub projects: BTreeMap<String, [f32; 4]>,
    pub groups: BTreeMap<String, [f32; 4]>,
    pub rail: Option<[f32; 4]>,
}

fn contains(rect: [f32; 4], point: [f32; 2]) -> bool {
    let [x, y, w, h] = rect;
    point[0] >= x && point[0] <= x + w && point[1] >= y && point[1] <= y + h
}

fn watch(map: &mut BTreeMap<String, [f32; 4]>, id: &str, rect: [f32; 4]) {
    if map.get(id) != Some(&rect) {
        map.insert(id.to_owned(), rect);
    }
}

pub(crate) fn watch_project(s: &mut State, id: &str, rect: [f32; 4], tx: &mut Tx) {
    watch(&mut s.rail.drag_geometry.projects, id, rect);
    tx.live_only();
}

pub(crate) fn watch_group(s: &mut State, id: &str, rect: [f32; 4], tx: &mut Tx) {
    watch(&mut s.rail.drag_geometry.groups, id, rect);
    tx.live_only();
}

pub(crate) fn watch_rail(s: &mut State, rect: [f32; 4], tx: &mut Tx) {
    if s.rail.drag_geometry.rail != Some(rect) {
        s.rail.drag_geometry.rail = Some(rect);
    }
    tx.live_only();
}

fn open(project: &&Project) -> bool {
    project.is_archived != Some(true)
}

/// One visible project row and the container it belongs to (`None`: root), in rail order.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct VisibleProject {
    pub id: String,
    pub group: Option<String>,
}

/// The project rows the current rail density draws, without group headers or archived rows.
pub(crate) fn visible_projects(
    projects: &[Project],
    groups: &[Group],
    collapsed: bool,
) -> Vec<VisibleProject> {
    let project = |id: &str| projects.iter().filter(open).find(|p| p.id == id);
    let mut out = Vec::new();
    for group in groups {
        if !collapsed && group.is_collapsed == Some(true) {
            continue;
        }
        for id in &group.project_ids {
            if project(id).is_some() {
                out.push(VisibleProject {
                    id: id.clone(),
                    group: Some(group.id.clone()),
                });
            }
        }
    }
    for project in projects.iter().filter(open) {
        if !groups.iter().any(|g| g.project_ids.contains(&project.id)) {
            out.push(VisibleProject {
                id: project.id.clone(),
                group: None,
            });
        }
    }
    out
}

fn root_order(projects: &[Project], groups: &[Group]) -> Vec<String> {
    projects
        .iter()
        .filter(open)
        .filter(|p| !groups.iter().any(|g| g.project_ids.contains(&p.id)))
        .map(|p| p.id.clone())
        .collect()
}

fn visible_group_order(group: &Group, projects: &[Project]) -> Vec<String> {
    group
        .project_ids
        .iter()
        .filter(|id| projects.iter().filter(open).any(|p| p.id == **id))
        .cloned()
        .collect()
}

fn container_ids(
    target: Option<&str>,
    projects: &[Project],
    groups: &[Group],
) -> Vec<String> {
    match target {
        None => root_order(projects, groups),
        Some(group) => groups
            .iter()
            .find(|g| g.id == group)
            .map(|g| visible_group_order(g, projects))
            .unwrap_or_default(),
    }
}

fn position_in_container(
    id: &str,
    target: Option<&str>,
    projects: &[Project],
    groups: &[Group],
) -> usize {
    container_ids(target, projects, groups)
        .iter()
        .position(|mine| mine == id)
        .unwrap_or(0)
}

/// Reinsert `id`, whose insertion index was computed in the list before removing it.
pub(crate) fn reinsert_order(order: &[String], id: &str, raw_index: usize) -> Vec<String> {
    let Some(source) = order.iter().position(|mine| mine == id) else {
        return order.to_vec();
    };
    let mut out: Vec<String> = order.iter().filter(|mine| *mine != id).cloned().collect();
    let index = if raw_index > source { raw_index - 1 } else { raw_index }.min(out.len());
    out.insert(index, id.to_owned());
    out
}

/// Replace the visible subsequence of `original` with `reordered_visible`, keeping entries the
/// rail does not draw (notably archived projects) instead of dropping them from the group.
fn merge_visible_order(
    original: &[String],
    visible: &[String],
    reordered_visible: &[String],
) -> Vec<String> {
    let mut visible_iter = reordered_visible.iter();
    let mut out = Vec::with_capacity(original.len());
    for id in original {
        if visible.contains(id) {
            if let Some(next) = visible_iter.next() {
                out.push(next.clone());
            }
        } else {
            out.push(id.clone());
        }
    }
    out.extend(visible_iter.cloned());
    out
}

/// The durable order change an accepted drop commits.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Commit {
    None,
    ReorderRoot(Vec<String>),
    ReorderGroup { group: String, order: Vec<String> },
    Move {
        project: String,
        target: Option<String>,
        index: usize,
        root_order: Option<Vec<String>>,
    },
    ReorderGroups(Vec<String>),
}

fn full_insertion_index(full: &[String], visible: &[String], visible_index: usize) -> usize {
    if visible_index >= visible.len() {
        return full.len();
    }
    full.iter()
        .position(|id| id == &visible[visible_index])
        .unwrap_or(full.len())
}

/// Plan the drop against current model state. Stale gestures whose subject disappeared commit
/// nothing; omitted grouped and archived entries are preserved by the merge rules above.
pub(crate) fn plan_commit(
    drag: &ProjectDrag,
    projects: &[Project],
    groups: &[Group],
) -> Commit {
    match &drag.subject {
        Subject::Project { id, .. } => {
            if !projects.iter().filter(open).any(|p| &p.id == id) {
                return Commit::None;
            }
            let current_group = groups
                .iter()
                .find(|g| g.project_ids.contains(id))
                .map(|g| g.id.clone());
            let target = drag.target_group.clone();
            if target == current_group {
                match target.as_deref() {
                    None => {
                        let order = root_order(projects, groups);
                        let next = reinsert_order(&order, id, drag.target_index);
                        if next != order { Commit::ReorderRoot(next) } else { Commit::None }
                    }
                    Some(group_id) => {
                        let Some(group) = groups.iter().find(|g| g.id == group_id) else {
                            return Commit::None;
                        };
                        let visible = visible_group_order(group, projects);
                        let reordered = reinsert_order(&visible, id, drag.target_index);
                        if reordered == visible {
                            return Commit::None;
                        }
                        Commit::ReorderGroup {
                            group: group_id.to_owned(),
                            order: merge_visible_order(&group.project_ids, &visible, &reordered),
                        }
                    }
                }
            } else {
                let visible = container_ids(target.as_deref(), projects, groups);
                let (index, root_order) = match target.as_deref() {
                    None => {
                        let mut root = visible.clone();
                        root.insert(drag.target_index.min(root.len()), id.clone());
                        (drag.target_index, Some(root))
                    }
                    Some(group_id) => {
                        let Some(group) = groups.iter().find(|g| g.id == group_id) else {
                            return Commit::None;
                        };
                        (
                            full_insertion_index(&group.project_ids, &visible, drag.target_index),
                            None,
                        )
                    }
                };
                Commit::Move {
                    project: id.clone(),
                    target,
                    index,
                    root_order,
                }
            }
        }
        Subject::Group { id } => {
            if !groups.iter().any(|g| &g.id == id) {
                return Commit::None;
            }
            let order: Vec<String> = groups.iter().map(|g| g.id.clone()).collect();
            let next = reinsert_order(&order, id, drag.target_index);
            if next != order { Commit::ReorderGroups(next) } else { Commit::None }
        }
    }
}

fn insertion_by_rects(
    ids: &[String],
    rects: &BTreeMap<String, [f32; 4]>,
    y: f32,
    fallback: usize,
) -> usize {
    let mut insertion = 0;
    let mut measured = false;
    for (index, id) in ids.iter().enumerate() {
        if let Some(rect) = rects.get(id) {
            measured = true;
            if y >= rect[1] + rect[3] / 2.0 {
                insertion = index + 1;
            }
        }
    }
    if measured { insertion.min(ids.len()) } else { fallback.min(ids.len()) }
}

fn inside_rail(geometry: &DragGeometry, point: [f32; 2]) -> bool {
    geometry.rail.is_none_or(|rect| contains(rect, point))
}

fn container_at_visual_insertion(
    visual: &[VisibleProject],
    insertion: usize,
    projects: &[Project],
    groups: &[Group],
) -> (Option<String>, usize) {
    if let Some(anchor) = visual.get(insertion) {
        let index = position_in_container(&anchor.id, anchor.group.as_deref(), projects, groups);
        return (anchor.group.clone(), index);
    }
    if let Some(previous) = visual.last() {
        let index = position_in_container(&previous.id, previous.group.as_deref(), projects, groups) + 1;
        return (previous.group.clone(), index);
    }
    (None, 0)
}

/// Recompute the drop target from the pointer and last-layout row/group rectangles.
pub(crate) fn update_target(s: &mut State) {
    let Some(drag) = s.rail.drag.as_ref() else {
        return;
    };
    let point = drag.point;
    let collapsed = drag.collapsed;
    let subject = drag.subject.clone();
    let projects = &s.projects.store.projects;
    let groups = &s.projects.store.groups;
    let geometry = s.rail.drag_geometry.clone();
    let inside = inside_rail(&geometry, point);
    let (target_group, target_index, target_visual) = match &subject {
        Subject::Project { id, group: source_group } => {
            let visual = visible_projects(projects, groups, collapsed);
            let visual_ids: Vec<String> = visual.iter().map(|p| p.id.clone()).collect();
            let visual_fallback = visual_ids.iter().position(|mine| mine == id).unwrap_or(0);
            let target_visual = insertion_by_rects(&visual_ids, &geometry.projects, point[1], visual_fallback);
            if collapsed {
                let (group, index) = container_at_visual_insertion(&visual, target_visual, projects, groups);
                (group, index, target_visual)
            } else {
                let hit_group = geometry
                    .groups
                    .iter()
                    .find(|(_, rect)| contains(**rect, point))
                    .map(|(id, _)| id.clone());
                let target_group = hit_group;
                let ids = container_ids(target_group.as_deref(), projects, groups);
                let folded = target_group.as_deref().is_some_and(|group| {
                    groups.iter().any(|g| g.id == group && g.is_collapsed == Some(true))
                });
                let fallback = if target_group == *source_group {
                    position_in_container(id, target_group.as_deref(), projects, groups)
                } else {
                    ids.len()
                };
                let target_index = if folded {
                    ids.len()
                } else {
                    insertion_by_rects(&ids, &geometry.projects, point[1], fallback)
                };
                (target_group, target_index, target_visual)
            }
        }
        Subject::Group { id } => {
            let ids: Vec<String> = groups.iter().map(|g| g.id.clone()).collect();
            let fallback = ids.iter().position(|mine| mine == id).unwrap_or(0);
            let index = insertion_by_rects(&ids, &geometry.groups, point[1], fallback);
            (None, index, index)
        }
    };
    if let Some(drag) = s.rail.drag.as_mut() {
        drag.inside = inside;
        drag.target_group = target_group;
        drag.target_index = target_index;
        drag.target_visual = target_visual;
    }
}

fn current_group(groups: &[Group], project: &str) -> Option<String> {
    groups
        .iter()
        .find(|g| g.project_ids.iter().any(|id| id == project))
        .map(|g| g.id.clone())
}

fn begin_drag(s: &mut State, subject: Subject, press: [f32; 2]) {
    let collapsed = !s.layout.record.rail_expanded;
    let projects = &s.projects.store.projects;
    let groups = &s.projects.store.groups;
    let (target_group, target_index, target_visual) = match &subject {
        Subject::Project { id, group } => {
            let visual = visible_projects(projects, groups, collapsed);
            let visual_index = visual.iter().position(|p| &p.id == id).unwrap_or(0);
            (
                group.clone(),
                position_in_container(id, group.as_deref(), projects, groups),
                visual_index,
            )
        }
        Subject::Group { id } => {
            let index = groups.iter().position(|g| &g.id == id).unwrap_or(0);
            (None, index, index)
        }
    };
    s.rail.drag = Some(ProjectDrag {
        subject,
        press,
        point: press,
        moving: false,
        inside: true,
        target_group,
        target_index,
        target_visual,
        collapsed,
        lift: Lift::Armed,
    });
}

enum Start {
    Project(String),
    Group(String),
}

impl Start {
    fn id(&self) -> &str {
        match self {
            Start::Project(id) | Start::Group(id) => id,
        }
    }

    fn subject(&self, s: &State) -> Subject {
        match self {
            Start::Project(id) => Subject::Project {
                id: id.clone(),
                group: current_group(&s.projects.store.groups, id),
            },
            Start::Group(id) => Subject::Group { id: id.clone() },
        }
    }

    fn kind(&self) -> &'static str {
        match self {
            Start::Project(_) => "project",
            Start::Group(_) => "group",
        }
    }
}

fn finish_drag(s: &mut State, start: &Start, cancelled: bool, tx: &mut Tx) {
    let Some(drag) = s.rail.drag.as_ref() else {
        return;
    };
    if drag.subject.id() != start.id() {
        return;
    }
    if !drag.moving {
        s.rail.drag = None;
        return;
    }
    let cancel = cancelled || !drag.inside;
    let mut cross_list_move = false;
    if cancel {
        log::info!("[rail] {} drag cancelled without persisting", start.kind());
    } else {
        let commit = plan_commit(drag, &s.projects.store.projects, &s.projects.store.groups);
        cross_list_move = matches!(commit, Commit::Move { .. });
        apply_commit(s, commit);
    }
    if cross_list_move {
        // React settles immediately when the row changes lists: there is no same-list snap-back.
        s.rail.drag = None;
        return;
    }
    let settle_at = s.now + SNAP_BACK_SECS;
    let fallback_at = s.now + LIFT_FALLBACK_SECS;
    if let Some(drag) = s.rail.drag.as_mut() {
        drag.lift = Lift::Settling { settle_at, fallback_at };
    }
    tx.animated();
    tx.color_motion(Spring::smooth(0.11, 0.0));
    tx.wake_at(settle_at);
}

fn drag_event(s: &mut State, start: Start, d: &mut Drag, tx: &mut Tx) {
    match d.phase {
        Phase::Down => begin_drag(s, start.subject(s), d.window_point()),
        Phase::Move => {
            let point = d.window_point();
            let mut crossed = false;
            if let Some(drag) = s.rail.drag.as_mut()
                && drag.subject.id() == start.id()
            {
                drag.point = point;
                if !drag.moving && d.dx.hypot(d.dy) >= DRAG_THRESHOLD {
                    drag.moving = true;
                    drag.lift = Lift::Held;
                    crossed = true;
                }
            }
            if crossed {
                log::info!("[rail] {} drag started", start.kind());
                tx.color_motion(Spring::smooth(0.15, 0.0));
            }
            if s.rail.drag.as_ref().is_some_and(|drag| drag.held()) {
                update_target(s);
                tx.animated();
            }
        }
        Phase::Up => {
            if let Some(drag) = s.rail.drag.as_mut()
                && drag.subject.id() == start.id()
            {
                drag.point = d.window_point();
                drag.inside = inside_rail(&s.rail.drag_geometry, drag.point);
            }
            finish_drag(s, &start, d.cancelled(), tx);
        }
    }
}

pub(crate) fn project_drag(id: String) -> impl Fn(&mut State, &mut Drag, &mut Tx) + 'static {
    move |s, d, tx| drag_event(s, Start::Project(id.clone()), d, tx)
}

pub(crate) fn group_drag(id: String) -> impl Fn(&mut State, &mut Drag, &mut Tx) + 'static {
    move |s, d, tx| drag_event(s, Start::Group(id.clone()), d, tx)
}

fn apply_commit(s: &mut State, commit: Commit) {
    let mut changed = false;
    match commit {
        Commit::None => {}
        Commit::ReorderRoot(order) => {
            s.projects_step(ProjectEvent::ReorderProjects(order));
            changed = true;
        }
        Commit::ReorderGroup { group, order } => {
            s.projects_step(ProjectEvent::ReorderProjectInGroup(group, order));
            changed = true;
        }
        Commit::Move {
            project,
            target,
            index,
            root_order,
        } => {
            s.projects_step(ProjectEvent::MoveProjectToGroup(project, target, Some(index)));
            if let Some(order) = root_order {
                s.projects_step(ProjectEvent::ReorderProjects(order));
            }
            changed = true;
        }
        Commit::ReorderGroups(order) => {
            s.projects_step(ProjectEvent::ReorderGroups(order));
            changed = true;
        }
    }
    if changed {
        s.projects_step(ProjectEvent::PersistProjectPrefs);
        log::info!("[rail] project drag committed");
    }
}

fn subject_present(s: &State, subject: &Subject) -> bool {
    match subject {
        Subject::Project { id, .. } => s
            .projects
            .store
            .projects
            .iter()
            .filter(open)
            .any(|p| &p.id == id),
        Subject::Group { id } => s.projects.store.groups.iter().any(|g| &g.id == id),
    }
}

/// Advance the lift timer. The short settle covers the normal snap-back; if the row itself is
/// gone, only the React-compatible 1.2 s fallback clears the lift state.
pub(crate) fn tick(s: &mut State, now: f64) -> (bool, Option<f64>) {
    let Some(drag) = s.rail.drag.as_ref() else {
        return (false, None);
    };
    let Lift::Settling { settle_at, fallback_at } = drag.lift else {
        return (false, None);
    };
    let present = subject_present(s, &drag.subject);
    if now >= fallback_at {
        log::warn!("[rail] project drag lift fallback cleared");
        s.rail.drag = None;
        return (true, None);
    }
    if present && now >= settle_at {
        s.rail.drag = None;
        return (true, None);
    }
    let due = if present { settle_at } else { fallback_at };
    (false, Some(due.min(fallback_at)))
}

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

#[cfg(test)]
#[path = "rail_drag_tests.rs"]
mod tests;
