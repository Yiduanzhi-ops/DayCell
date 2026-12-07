// DayCell 桌面提醒（v8.118）
//
// 分工：Rust 只当闹钟，不重算业务口径。
//   到点 → emit 给主窗口 → 前端用 DayDetail 算标题/正文 → invoke 回传 → 这里弹系统通知。
//   前端 2 秒没回就重发一次，再失败用兜底文案，保证「准点必有提醒」。
//
// 时钟：60 秒一次 tick，每次重算「今天的目标时间是否已过且未发」，
//   不用 sleep 到点——休眠唤醒 / 系统改时间都能自然恢复。
//   补发窗口 60 分钟：9 点睡过头到 10 点还会提醒，下午才醒就不发早间了。
//
// v8.119 待办到点提醒：前端把「今天有时刻的未完成待办」压成一张表推过来
//   （notify_set_schedule），这里只按 at - lead 到点叫人，不再回问前端——
//   主窗口被 rebuild_panel 销毁时，到点也照样能发。

use chrono::{Local, NaiveDateTime, NaiveTime};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_notification::NotificationExt;

const DEFAULT_MORNING: &str = "09:00";
const DEFAULT_EVENING: &str = "17:20";
/// 错过触发点多久之内还补发
const GRACE_MINUTES: i64 = 60;
const PREF_FILE: &str = "notify.json";
const STATE_FILE: &str = "notify-state.json";
const TODO_STATE_FILE: &str = "notify-todos.json";
/// 截止型（due）过了时刻多久还催一下；提醒型（at）过了点就不发
const DUE_GRACE_MINUTES: i64 = 30;
/// 等前端回传摘要的时长
const REPLY_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Prefs {
    /// 总开关
    pub enabled: bool,
    /// "HH:MM"，本地时间
    pub morning: String,
    pub evening: String,
    /// v8.119 待办到点前单独提醒
    pub todo_enabled: bool,
    /// v8.119 提前几分钟
    pub lead_min: i64,
}

impl Default for Prefs {
    fn default() -> Self {
        Self {
            enabled: true,
            morning: DEFAULT_MORNING.to_string(),
            evening: DEFAULT_EVENING.to_string(),
            todo_enabled: true,
            lead_min: 10,
        }
    }
}

/// 前端推来的一张时刻表条目（只够发通知用，不含业务）
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct TodoItem {
    pub id: String,
    pub text: String,
    /// "HH:MM"
    pub at: String,
    /// "at" | "due"
    pub kind: String,
}

/// 今天已发过的待办提醒。key = id@at@kind，跨天作废。
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
struct SentTodos {
    date: String,
    keys: Vec<String>,
}

/// 当天已发的档位。跨天自动作废（date 不同）。
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
struct SentState {
    date: String,
    slots: Vec<String>,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Slot {
    Morning,
    Evening,
}

impl Slot {
    fn tag(self) -> &'static str {
        match self {
            Slot::Morning => "morning",
            Slot::Evening => "evening",
        }
    }
}

pub struct NotifyCore {
    prefs: Mutex<Prefs>,
    sent: Mutex<SentState>,
    /// v8.119 前端推来的时刻表（内存即可：前端每次启动/数据变更都会重推）
    todos: Mutex<Vec<TodoItem>>,
    sent_todos: Mutex<SentTodos>,
    /// 等待前端回传的通道：(request_id, sender)
    pending: Mutex<Option<(u64, mpsc::Sender<(String, String)>)>>,
    seq: AtomicU64,
    in_flight: AtomicBool,
}

impl NotifyCore {
    fn new(prefs: Prefs, sent: SentState, sent_todos: SentTodos) -> Self {
        Self {
            prefs: Mutex::new(prefs),
            sent: Mutex::new(sent),
            todos: Mutex::new(Vec::new()),
            sent_todos: Mutex::new(sent_todos),
            pending: Mutex::new(None),
            seq: AtomicU64::new(1),
            in_flight: AtomicBool::new(false),
        }
    }
}

// ---------------- 纯函数：什么时候该发 ----------------

/// 解析 "HH:MM"；非法返回 None（调用方回落默认值）。
pub fn parse_hm(s: &str) -> Option<NaiveTime> {
    let t = s.trim();
    // 允许 "9:00" 这种单位数小时
    if t.len() == 4 && !t.starts_with('0') {
        NaiveTime::parse_from_str(&format!("0{t}"), "%H:%M").ok()
    } else {
        NaiveTime::parse_from_str(t, "%H:%M").ok()
    }
}

/// 该发哪一档：返回「已过触发点、仍在补发窗口内、今天还没发过」的最早一档。
pub fn due_slot(
    now: NaiveDateTime,
    morning: NaiveTime,
    evening: NaiveTime,
    sent_date: &str,
    sent_slots: &[String],
) -> Option<Slot> {
    let today = now.date().format("%Y-%m-%d").to_string();
    let candidates = [(Slot::Morning, morning), (Slot::Evening, evening)];

    let mut best: Option<(Slot, NaiveDateTime)> = None;
    for (slot, at) in candidates {
        let target = now.date().and_time(at);
        let late = now.signed_duration_since(target).num_minutes();
        if late < 0 || late > GRACE_MINUTES {
            continue;
        }
        if sent_date == today && sent_slots.iter().any(|s| s == slot.tag()) {
            continue;
        }
        match best {
            Some((_, b)) if b <= target => {}
            _ => best = Some((slot, target)),
        }
    }
    best.map(|(slot, _)| slot)
}

// ---------------- 待办到点提醒（v8.119） ----------------

/// 一条命中的待办提醒
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TodoHit {
    pub key: String,
    pub text: String,
    pub at: String,
    pub kind: String,
    /// 距 at 还有几分钟（负数 = 已过点）
    pub mins_left: i64,
}

/// 正文最多点名几条 / 单个名字最多几个字（与前端 buildDigest 同口径）
const TODO_MAX_NAMES: usize = 2;
const TODO_NAME_MAX: usize = 10;
/// 单条提醒的标题是「这件事叫什么」，比正文宽一些
const TODO_TITLE_MAX: usize = 16;

fn clip(s: &str, max: usize) -> String {
    let t = s.trim();
    if t.chars().count() <= max {
        return t.to_string();
    }
    let head: String = t.chars().take(max).collect();
    format!("{head}…")
}

fn join_names(list: &[String]) -> String {
    let shown: Vec<String> = list.iter().take(TODO_MAX_NAMES).map(|s| clip(s, TODO_NAME_MAX)).collect();
    let rest = list.len() - shown.len();
    let base = shown.join("、");
    if rest == 0 {
        base
    } else if rest == 1 {
        format!("{base}…")
    } else {
        format!("{base} 等 {rest} 项")
    }
}

/// 哪些待办该喊了。
///
/// 触发点 = at - lead，两种语义的差别只在「过了点还认多久」：
///  - at（提醒/开始）：只到时刻为止——到点之后再说「要开始了」没意义
///  - due（截止）：过了时刻还催 30 分钟，别让人错过交房租这种事
///
/// 命中后按时刻升序返回，供同一分钟的多条合并。
pub fn due_todos(
    now: NaiveDateTime,
    items: &[TodoItem],
    lead_min: i64,
    sent_date: &str,
    sent_keys: &[String],
) -> Vec<TodoHit> {
    let today = now.date().format("%Y-%m-%d").to_string();
    let lead = lead_min.max(0);
    let mut hits: Vec<TodoHit> = Vec::new();

    for it in items {
        let Some(t) = parse_hm(&it.at) else { continue };
        let at_dt = now.date().and_time(t);
        let trigger = at_dt - chrono::Duration::minutes(lead);
        if now < trigger {
            continue;
        }
        let is_due = it.kind == "due";
        if is_due {
            if now > at_dt + chrono::Duration::minutes(DUE_GRACE_MINUTES) {
                continue;
            }
        } else if now >= at_dt {
            continue;
        }

        let key = format!("{}@{}@{}", it.id, it.at, if is_due { "due" } else { "at" });
        if sent_date == today && sent_keys.iter().any(|k| k == &key) {
            continue;
        }

        let secs = (at_dt - now).num_seconds();
        let mins_left = (secs as f64 / 60.0).round() as i64;
        hits.push(TodoHit {
            key,
            text: it.text.clone(),
            at: it.at.clone(),
            kind: if is_due { "due".to_string() } else { "at".to_string() },
            mins_left,
        });
    }

    hits.sort_by(|a, b| a.at.cmp(&b.at));
    hits
}

/// 单条或合并成一条。单条标题就是「那件事」，多条标题只给数量，正文列名字。
pub fn compose_todo(hits: &[TodoHit]) -> (String, String) {
    if hits.is_empty() {
        return (String::new(), String::new());
    }
    if hits.len() == 1 {
        let h = &hits[0];
        let verb = if h.kind == "due" { "截止" } else { "开始" };
        let body = if h.mins_left > 0 {
            format!("{} 分钟后{} · {}", h.mins_left, verb, h.at)
        } else if h.kind == "due" {
            format!("已过截止 · {}", h.at)
        } else {
            format!("已到点 · {}", h.at)
        };
        return (clip(&h.text, TODO_TITLE_MAX), body);
    }
    let n = hits.len();
    let mins = hits.iter().map(|h| h.mins_left).min().unwrap_or(0);
    let title = if mins > 0 {
        format!("{n} 件 {mins} 分钟后")
    } else {
        format!("{n} 件到点了")
    };
    let names: Vec<String> = hits.iter().map(|h| h.text.clone()).collect();
    (title, join_names(&names))
}

fn fire_todos(app: &AppHandle, prefs: &Prefs, fake_now: Option<NaiveDateTime>, force: bool) {
    let core = app.state::<NotifyCore>();
    let items = core.todos.lock().map(|g| g.clone()).unwrap_or_default();
    if items.is_empty() {
        if force {
            eprintln!("[notify] todo schedule is empty");
        }
        return;
    }
    let now = fake_now.unwrap_or_else(|| Local::now().naive_local());
    let sent = core.sent_todos.lock().map(|g| g.clone()).unwrap_or_default();
    let hits = due_todos(now, &items, prefs.lead_min, &sent.date, &sent.keys);
    if hits.is_empty() {
        if force {
            eprintln!("[notify] todo: nothing due at {}", now.format("%H:%M"));
        }
        return;
    }

    let (title, body) = compose_todo(&hits);
    match app.notification().builder().title(&title).body(&body).show() {
        Ok(()) => {
            eprintln!("[notify] todo sent ({}): {title} / {body}", hits.len());
            if !force {
                let today = Local::now().date_naive().format("%Y-%m-%d").to_string();
                if let Ok(mut st) = core.sent_todos.lock() {
                    if st.date != today {
                        st.date = today;
                        st.keys.clear();
                    }
                    for h in &hits {
                        if !st.keys.iter().any(|k| k == &h.key) {
                            st.keys.push(h.key.clone());
                        }
                    }
                    write_json(app, TODO_STATE_FILE, &*st);
                }
            }
        }
        Err(e) => eprintln!("[notify] todo show failed: {e}"),
    }
}

// ---------------- 配置与状态落盘 ----------------

fn config_dir(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok()
}

fn read_json<T: for<'de> Deserialize<'de> + Default>(app: &AppHandle, name: &str) -> T {
    let Some(dir) = config_dir(app) else {
        return T::default();
    };
    let path = dir.join(name);
    std::fs::read_to_string(&path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn write_json<T: Serialize>(app: &AppHandle, name: &str, v: &T) {
    let Some(dir) = config_dir(app) else { return };
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let path = dir.join(name);
    match serde_json::to_string_pretty(v) {
        Ok(s) => {
            if let Err(e) = std::fs::write(&path, s) {
                eprintln!("[notify] write {name} failed: {e}");
            }
        }
        Err(e) => eprintln!("[notify] encode {name} failed: {e}"),
    }
}

// ---------------- 发送链路 ----------------

/// 向前端要摘要；2 秒超时重发一次，再失败用兜底文案。
fn ask_digest(app: &AppHandle, slot: Slot) -> Option<(String, String)> {
    for attempt in 0..2 {
        let id = app
            .state::<NotifyCore>()
            .seq
            .fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel();
        *app.state::<NotifyCore>().pending.lock().unwrap() = Some((id, tx));

        #[derive(Clone, Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Req {
            request_id: u64,
            slot: &'static str,
        }
        if let Err(e) = app.emit_to("main", "notify:digest", Req { request_id: id, slot: slot.tag() }) {
            eprintln!("[notify] emit failed (attempt {attempt}): {e}");
        }

        match rx.recv_timeout(REPLY_TIMEOUT) {
            Ok(v) => return Some(v),
            Err(_) => eprintln!("[notify] no reply (attempt {attempt}), retry"),
        }
    }
    None
}

fn fire(app: &AppHandle, slot: Slot, force: bool) {
    let core = app.state::<NotifyCore>();
    if !force && core.in_flight.swap(true, Ordering::SeqCst) {
        return; // 上一档还没走完
    }

    let digest = ask_digest(app, slot);
    let (title, body) = match digest {
        Some((t, b)) => (t, b),
        None => {
            eprintln!("[notify] frontend silent, fallback body");
            ("DayCell".to_string(), "该看看今天的事了。".to_string())
        }
    };

    // 前端用空标题表示「今天没什么要提醒的」——不打扰
    if title.trim().is_empty() {
        eprintln!("[notify] slot {} skipped (empty digest)", slot.tag());
    } else {
        let res = app
            .notification()
            .builder()
            .title(&title)
            .body(&body)
            .show();
        match res {
            Ok(()) => {
                eprintln!("[notify] sent: {title} / {body}");
                if !force {
                    let mut sent = core.sent.lock().unwrap();
                    let today = Local::now().date_naive().format("%Y-%m-%d").to_string();
                    if sent.date != today {
                        sent.date = today;
                        sent.slots.clear();
                    }
                    sent.slots.push(slot.tag().to_string());
                    write_json(app, STATE_FILE, &*sent);
                }
            }
            Err(e) => eprintln!("[notify] show failed: {e}"),
        }
    }

    if !force {
        core.in_flight.store(false, Ordering::SeqCst);
    }
}

fn tick(app: &AppHandle) {
    let core = app.state::<NotifyCore>();
    let prefs = core.prefs.lock().unwrap().clone();
    if !prefs.enabled {
        return;
    }
    let now = Local::now().naive_local();
    let morning = parse_hm(&prefs.morning).unwrap_or_else(|| parse_hm(DEFAULT_MORNING).unwrap());
    let evening = parse_hm(&prefs.evening).unwrap_or_else(|| parse_hm(DEFAULT_EVENING).unwrap());
    let sent = core.sent.lock().unwrap().clone();

    if let Some(slot) = due_slot(now, morning, evening, &sent.date, &sent.slots) {
        eprintln!("[notify] due: {}", slot.tag());
        fire(app, slot, false);
    }

    // v8.119：待办到点提醒（同一分钟的多条在 Rust 侧合并成一条）
    if prefs.todo_enabled {
        fire_todos(app, &prefs, None, false);
    }
}

// ---------------- 启动 ----------------

pub fn init(app: &AppHandle) {
    let prefs: Prefs = read_json(app, PREF_FILE);
    let sent: SentState = read_json(app, STATE_FILE);
    let sent_todos: SentTodos = read_json(app, TODO_STATE_FILE);
    app.manage(NotifyCore::new(prefs, sent, sent_todos));
    eprintln!("[notify] init done");

    // 端到端调试（启动 12 秒后）：
    //   DAYCELL_NOTIFY_FIRE=morning|evening → 强制走一次摘要
    //   DAYCELL_NOTIFY_FIRE=todo:HH:MM     → 把「现在」伪装成 HH:MM 跑真实判定并真发
    if let Ok(which) = std::env::var("DAYCELL_NOTIFY_FIRE") {
        let h = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(12));
            if let Some(hhmm) = which.strip_prefix("todo:") {
                let fake = Local::now()
                    .date_naive()
                    .and_time(parse_hm(hhmm).unwrap_or_else(|| Local::now().time()));
                let prefs = h.state::<NotifyCore>().prefs.lock().unwrap().clone();
                eprintln!("[notify] DEBUG todo fire at {}", fake.format("%H:%M"));
                fire_todos(&h, &prefs, Some(fake), true);
                return;
            }
            let slot = if which == "evening" { Slot::Evening } else { Slot::Morning };
            eprintln!("[notify] DEBUG fire {}", slot.tag());
            fire(&h, slot, true);
        });
    }

    let h = app.clone();
    std::thread::spawn(move || loop {
        tick(&h);
        std::thread::sleep(Duration::from_secs(60));
    });
}

// ---------------- 前端命令 ----------------

#[tauri::command]
pub fn notify_set_prefs(app: AppHandle, prefs: Prefs) -> Result<(), String> {
    let core = app.state::<NotifyCore>();
    {
        let mut p = core.prefs.lock().map_err(|e| e.to_string())?;
        *p = prefs.clone();
    }
    write_json(&app, PREF_FILE, &prefs);
    eprintln!("[notify] prefs = {prefs:?}");
    Ok(())
}

#[tauri::command]
pub fn notify_send(app: AppHandle, request_id: u64, title: String, body: String) -> bool {
    let core = app.state::<NotifyCore>();
    let mut pending = match core.pending.lock() {
        Ok(g) => g,
        Err(_) => return false,
    };
    match pending.take() {
        Some((id, tx)) if id == request_id => {
            let _ = tx.send((title, body));
            true
        }
        _ => false,
    }
}

/// v8.119：前端推「今天有时刻的未完成待办」。内存保存，启动/每次数据变更都会重推。
#[tauri::command]
pub fn notify_set_schedule(app: AppHandle, items: Vec<TodoItem>) -> Result<(), String> {
    let core = app.state::<NotifyCore>();
    let n = items.len();
    let brief = items
        .iter()
        .map(|i| format!("{}@{}({})", i.text, i.at, i.kind))
        .collect::<Vec<_>>()
        .join(" | ");
    {
        let mut g = core.todos.lock().map_err(|e| e.to_string())?;
        *g = items;
    }
    eprintln!("[notify] schedule = {n} items :: {brief}");
    Ok(())
}

/// 前端加载完成（含主窗口被重建后）：当前只做探活，保留命令便于后续扩展
#[tauri::command]
pub fn notify_ready() {}

// ---------------- 单测：只测纯函数 ----------------

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{NaiveDate, Timelike};

    fn hm(s: &str) -> NaiveTime {
        parse_hm(s).unwrap()
    }
    fn at(date: &str, time: &str) -> NaiveDateTime {
        NaiveDate::parse_from_str(date, "%Y-%m-%d")
            .unwrap()
            .and_hms_opt(0, 0, 0)
            .unwrap()
            + chrono::Duration::minutes(
                hm(time).num_seconds_from_midnight() as i64 / 60,
            )
    }

    #[test]
    fn parse_accepts_padded_and_single_digit_hour() {
        assert_eq!(parse_hm("09:00").unwrap().num_seconds_from_midnight(), 9 * 3600);
        assert_eq!(parse_hm("9:00").unwrap().num_seconds_from_midnight(), 9 * 3600);
        assert_eq!(parse_hm("17:20").unwrap().num_seconds_from_midnight(), 17 * 3600 + 20 * 60);
        assert!(parse_hm("25:00").is_none());
        assert!(parse_hm("").is_none());
    }

    #[test]
    fn morning_due_within_grace_only() {
        let m = hm("09:00");
        let e = hm("17:20");
        // 9:30 未发 → 早间
        assert_eq!(due_slot(at("2026-12-07", "09:30"), m, e, "", &[]), Some(Slot::Morning));
        // 10:30 超过 60 分钟补发窗口 → 不发
        assert_eq!(due_slot(at("2026-12-07", "10:30"), m, e, "", &[]), None);
        // 08:00 还没到点
        assert_eq!(due_slot(at("2026-12-07", "08:00"), m, e, "", &[]), None);
    }

    #[test]
    fn sent_slot_is_skipped_same_day() {
        let m = hm("09:00");
        let e = hm("17:20");
        let sent = vec!["morning".to_string()];
        assert_eq!(due_slot(at("2026-12-07", "09:30"), m, e, "2026-12-07", &sent), None);
        // 昨天发过不影响今天
        assert_eq!(
            due_slot(at("2026-12-07", "09:30"), m, e, "2026-12-06", &sent),
            Some(Slot::Morning)
        );
    }

    #[test]
    fn two_slots_close_together_do_not_repeat() {
        // 用户把两档都设在 9 点附近：发完早间后，晚间仍能各发一次，不会来回重复
        let m = hm("09:00");
        let e = hm("09:10");
        let mut sent: Vec<String> = vec![];
        let first = due_slot(at("2026-12-07", "09:12"), m, e, "2026-12-07", &sent);
        assert_eq!(first, Some(Slot::Morning));
        sent.push("morning".to_string());
        let second = due_slot(at("2026-12-07", "09:12"), m, e, "2026-12-07", &sent);
        assert_eq!(second, Some(Slot::Evening));
        sent.push("evening".to_string());
        assert_eq!(due_slot(at("2026-12-07", "09:12"), m, e, "2026-12-07", &sent), None);
    }

    #[test]
    fn evening_after_morning() {
        let m = hm("09:00");
        let e = hm("17:20");
        assert_eq!(
            due_slot(at("2026-12-07", "17:40"), m, e, "2026-12-07", &["morning".to_string()]),
            Some(Slot::Evening)
        );
        // 17:20 前不发
        assert_eq!(
            due_slot(at("2026-12-07", "17:10"), m, e, "2026-12-07", &["morning".to_string()]),
            None
        );
    }

    fn item(id: &str, text: &str, at: &str, kind: &str) -> TodoItem {
        TodoItem { id: id.into(), text: text.into(), at: at.into(), kind: kind.into() }
    }

    #[test]
    fn todo_fires_only_inside_lead_window() {
        let items = vec![item("t1", "写周报", "09:00", "at")];
        // 提前 10 分钟：8:49 还没进窗口
        assert!(due_todos(at("2026-12-07", "08:49"), &items, 10, "", &[]).is_empty());
        // 8:50 正好进窗口，剩 10 分钟
        let h = due_todos(at("2026-12-07", "08:50"), &items, 10, "", &[]);
        assert_eq!(h.len(), 1);
        assert_eq!(h[0].mins_left, 10);
        // 8:59 仍在窗口（剩 1 分钟）
        assert_eq!(due_todos(at("2026-12-07", "08:59"), &items, 10, "", &[])[0].mins_left, 1);
        // 到点之后提醒型不再发（说「要开始了」已经晚了）
        assert!(due_todos(at("2026-12-07", "09:00"), &items, 10, "", &[]).is_empty());
    }

    #[test]
    fn todo_created_late_still_fires() {
        // 8:55 才建这条 9:00 的待办：触发点 8:50 已过，但只要还没到点就该提醒
        let items = vec![item("t1", "开会", "09:00", "at")];
        let h = due_todos(at("2026-12-07", "08:55"), &items, 10, "", &[]);
        assert_eq!(h.len(), 1);
        assert_eq!(h[0].mins_left, 5);
    }

    #[test]
    fn todo_due_grace_is_30_minutes() {
        let items = vec![item("t1", "交房租", "17:20", "due")];
        let lead = 10;
        assert!(due_todos(at("2026-12-07", "17:09"), &items, lead, "", &[]).is_empty());
        assert_eq!(due_todos(at("2026-12-07", "17:10"), &items, lead, "", &[])[0].mins_left, 10);
        // 到点那一刻仍算（剩 0 分钟）
        let zero = due_todos(at("2026-12-07", "17:20"), &items, lead, "", &[]);
        assert_eq!(zero[0].mins_left, 0);
        // 过点 30 分钟内还催
        assert_eq!(due_todos(at("2026-12-07", "17:50"), &items, lead, "", &[])[0].mins_left, -30);
        // 超过 30 分钟不再打扰
        assert!(due_todos(at("2026-12-07", "17:51"), &items, lead, "", &[]).is_empty());
    }

    #[test]
    fn todo_deduped_by_id_and_time() {
        let items = vec![item("t1", "写周报", "09:00", "at")];
        let sent = vec!["t1@09:00@at".to_string()];
        assert!(due_todos(at("2026-12-07", "08:55"), &items, 10, "2026-12-07", &sent).is_empty());
        // 换一天同一个 key 不算发过
        assert_eq!(
            due_todos(at("2026-12-08", "08:55"), &items, 10, "2026-12-07", &sent).len(),
            1
        );
    }

    #[test]
    fn todo_notice_single_and_merged() {
        let one = vec![TodoHit {
            key: "a".into(), text: "写周报".into(), at: "09:00".into(),
            kind: "at".into(), mins_left: 10,
        }];
        assert_eq!(compose_todo(&one), ("写周报".to_string(), "10 分钟后开始 · 09:00".to_string()));

        let due = vec![TodoHit {
            key: "b".into(), text: "交房租".into(), at: "17:20".into(),
            kind: "due".into(), mins_left: -3,
        }];
        assert_eq!(compose_todo(&due), ("交房租".to_string(), "已过截止 · 17:20".to_string()));

        // 三条同一分钟：标题只给数量，正文点名 2 条，剩 1 条用省略号
        let three: Vec<TodoHit> = (0..3)
            .map(|i| TodoHit {
                key: format!("k{i}"), text: format!("任务{i}"), at: "09:00".into(),
                kind: "at".into(), mins_left: 5,
            })
            .collect();
        assert_eq!(
            compose_todo(&three),
            ("3 件 5 分钟后".to_string(), "任务0、任务1…".to_string())
        );
    }

}
