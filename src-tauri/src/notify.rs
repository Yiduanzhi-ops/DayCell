// DayCell 桌面提醒（v8.118）
//
// 分工：Rust 只当闹钟，不重算业务口径。
//   到点 → emit 给主窗口 → 前端用 DayDetail 算标题/正文 → invoke 回传 → 这里弹系统通知。
//   前端 2 秒没回就重发一次，再失败用兜底文案，保证「准点必有提醒」。
//
// 时钟：60 秒一次 tick，每次重算「今天的目标时间是否已过且未发」，
//   不用 sleep 到点——休眠唤醒 / 系统改时间都能自然恢复。
//   补发窗口 60 分钟：9 点睡过头到 10 点还会提醒，下午才醒就不发早间了。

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
/// 等前端回传摘要的时长
const REPLY_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct Prefs {
    pub enabled: bool,
    /// "HH:MM"，本地时间
    pub morning: String,
    pub evening: String,
}

impl Default for Prefs {
    fn default() -> Self {
        Self {
            enabled: true,
            morning: DEFAULT_MORNING.to_string(),
            evening: DEFAULT_EVENING.to_string(),
        }
    }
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
    /// 等待前端回传的通道：(request_id, sender)
    pending: Mutex<Option<(u64, mpsc::Sender<(String, String)>)>>,
    seq: AtomicU64,
    in_flight: AtomicBool,
}

impl NotifyCore {
    fn new(prefs: Prefs, sent: SentState) -> Self {
        Self {
            prefs: Mutex::new(prefs),
            sent: Mutex::new(sent),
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
}

// ---------------- 启动 ----------------

pub fn init(app: &AppHandle) {
    let prefs: Prefs = read_json(app, PREF_FILE);
    let sent: SentState = read_json(app, STATE_FILE);
    app.manage(NotifyCore::new(prefs, sent));
    eprintln!("[notify] init done");

    // 端到端调试：DAYCELL_NOTIFY_FIRE=morning|evening 时启动 12 秒后强制走一次
    if let Ok(which) = std::env::var("DAYCELL_NOTIFY_FIRE") {
        let h = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(12));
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
}
