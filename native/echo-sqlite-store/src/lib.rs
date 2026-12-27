use napi_derive::napi;
use once_cell::sync::Lazy;
use rusqlite::backup::{Backup, StepResult};
use rusqlite::types::{Value as SqlValue, ValueRef};
use rusqlite::{params, params_from_iter, Connection, OpenFlags, OptionalExtension, Transaction};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

const DEFAULT_PLAYBACK_QUEUE_ID: &str = "queue:default";

static DATABASE: Lazy<Mutex<Option<Connection>>> = Lazy::new(|| Mutex::new(None));
static PLUGIN_DATABASES: Lazy<Mutex<HashMap<String, Connection>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

type NativeResult<T> = napi::Result<T>;

#[derive(Clone)]
struct QueueData {
    id: String,
    title: String,
    subtitle: String,
    cover_url: String,
    queue_type: String,
    songs: Vec<Value>,
    filtered_invalid_count: i64,
    queued_next_track_ids: Vec<String>,
    current_track_id: Option<String>,
    created_at: i64,
    updated_at: i64,
    dynamic: bool,
    meta: Value,
    /// 按账号记录的最后使用序号（账号键为字符串，匿名账号为 "0"）；
    /// 队列内容与全局时间戳共享，只有这份使用记录按账号隔离。
    usage_by_account: BTreeMap<String, i64>,
}

struct QueueRow {
    id: String,
    title: String,
    subtitle: String,
    cover_url: String,
    queue_type: String,
    active: i64,
    last_non_fm: i64,
    current_track_id: Option<String>,
    filtered_invalid_count: i64,
    queued_next_track_ids_json: String,
    dynamic: i64,
    meta_json: String,
    created_at: i64,
    updated_at: i64,
}

fn err(reason: impl Into<String>) -> napi::Error {
    napi::Error::from_reason(reason.into())
}

fn map_sql<T>(result: rusqlite::Result<T>) -> NativeResult<T> {
    result.map_err(|error| err(format!("SQLite error: {error}")))
}

fn map_json<T>(result: serde_json::Result<T>) -> NativeResult<T> {
    result.map_err(|error| err(format!("JSON error: {error}")))
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

fn with_connection<T>(callback: impl FnOnce(&Connection) -> NativeResult<T>) -> NativeResult<T> {
    let guard = DATABASE
        .lock()
        .map_err(|error| err(format!("Database lock failed: {error}")))?;
    let connection = guard
        .as_ref()
        .ok_or_else(|| err("Storage database is not initialized"))?;
    callback(connection)
}

fn with_connection_mut<T>(
    callback: impl FnOnce(&mut Connection) -> NativeResult<T>,
) -> NativeResult<T> {
    let mut guard = DATABASE
        .lock()
        .map_err(|error| err(format!("Database lock failed: {error}")))?;
    let connection = guard
        .as_mut()
        .ok_or_else(|| err("Storage database is not initialized"))?;
    callback(connection)
}

/// play_history 的列与约束：新库建表与旧库重建共用同一份定义，避免两处 DDL 漂移。
const PLAY_HISTORY_BODY: &str = r#"
          account_id TEXT NOT NULL DEFAULT '',
          song_key TEXT NOT NULL,
          history_key TEXT NOT NULL,
          last_played_at INTEGER NOT NULL,
          play_count INTEGER NOT NULL DEFAULT 1,
          listened_ms INTEGER NOT NULL DEFAULT 0,
          source INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (account_id, song_key),
          UNIQUE (account_id, history_key),
          FOREIGN KEY (song_key) REFERENCES songs(song_key) ON DELETE CASCADE
        "#;

fn ensure_schema(connection: &Connection) -> NativeResult<()> {
    map_sql(connection.execute_batch(
        r#"
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;
        PRAGMA synchronous = NORMAL;
        PRAGMA temp_store = MEMORY;
        PRAGMA busy_timeout = 5000;

        CREATE TABLE IF NOT EXISTS app_kv (
          key TEXT PRIMARY KEY,
          value_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS playback_queues (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          subtitle TEXT NOT NULL DEFAULT '',
          cover_url TEXT NOT NULL DEFAULT '',
          type TEXT NOT NULL,
          active INTEGER NOT NULL DEFAULT 0,
          last_non_fm INTEGER NOT NULL DEFAULT 0,
          current_track_id TEXT,
          filtered_invalid_count INTEGER NOT NULL DEFAULT 0,
          queued_next_track_ids_json TEXT NOT NULL DEFAULT '[]',
          dynamic INTEGER NOT NULL DEFAULT 0,
          meta_json TEXT NOT NULL DEFAULT '{}',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS playback_queue_usage (
          queue_id TEXT NOT NULL,
          account_id TEXT NOT NULL,
          last_used INTEGER NOT NULL,
          PRIMARY KEY (queue_id, account_id),
          FOREIGN KEY (queue_id) REFERENCES playback_queues(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS songs (
          song_key TEXT PRIMARY KEY,
          source_id TEXT,
          hash TEXT,
          title TEXT NOT NULL,
          artist TEXT NOT NULL DEFAULT '',
          album TEXT NOT NULL DEFAULT '',
          cover_url TEXT NOT NULL DEFAULT '',
          duration INTEGER NOT NULL DEFAULT 0,
          payload_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS queue_items (
          queue_id TEXT NOT NULL,
          song_key TEXT NOT NULL,
          position INTEGER NOT NULL,
          added_at INTEGER NOT NULL,
          PRIMARY KEY (queue_id, position),
          FOREIGN KEY (queue_id) REFERENCES playback_queues(id) ON DELETE CASCADE,
          FOREIGN KEY (song_key) REFERENCES songs(song_key) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_queue_items_queue_position
          ON queue_items(queue_id, position);

        CREATE INDEX IF NOT EXISTS idx_queue_items_song_key
          ON queue_items(song_key);
        "#,
    ))?;
    map_sql(connection.execute(
        &format!("CREATE TABLE IF NOT EXISTS play_history ({PLAY_HISTORY_BODY})"),
        [],
    ))?;
    map_sql(connection.execute(
        "CREATE TABLE IF NOT EXISTS listen_totals (
          account_id TEXT PRIMARY KEY,
          listened_ms INTEGER NOT NULL DEFAULT 0
        )",
        [],
    ))?;
    Ok(())
}

/// 老库补列：`CREATE TABLE IF NOT EXISTS` 不会给已存在的表加列，需幂等补列。
/// 每次启动都会执行，列已存在时直接返回。
fn ensure_play_history_columns(connection: &Connection) -> NativeResult<()> {
    let has_listened_ms: i64 = map_sql(connection.query_row(
        "SELECT COUNT(*) FROM pragma_table_info('play_history') WHERE name = 'listened_ms'",
        [],
        |row| row.get(0),
    ))?;
    if has_listened_ms == 0 {
        map_sql(connection.execute(
            "ALTER TABLE play_history ADD COLUMN listened_ms INTEGER NOT NULL DEFAULT 0",
            [],
        ))?;
    }
    // source 保存官方私 FM 的播放入口来源位（s 字段），老数据统一为 0。
    let has_source: i64 = map_sql(connection.query_row(
        "SELECT COUNT(*) FROM pragma_table_info('play_history') WHERE name = 'source'",
        [],
        |row| row.get(0),
    ))?;
    if has_source == 0 {
        map_sql(connection.execute(
            "ALTER TABLE play_history ADD COLUMN source INTEGER NOT NULL DEFAULT 0",
            [],
        ))?;
    }
    Ok(())
}

/// 播放历史按账号隔离：旧表以 song_key 为单主键，无法同时容纳多账号的同一首歌，
/// 需要一次性重建为 (account_id, song_key) 复合主键。旧行统一写入空账号 ''（legacy 未归属），
/// 由前端首次访问时调用 `history_adopt_legacy` 归给当前账号，避免升级后历史凭空消失。
fn ensure_play_history_accounts(connection: &Connection) -> NativeResult<()> {
    let has_account_id: i64 = map_sql(connection.query_row(
        "SELECT COUNT(*) FROM pragma_table_info('play_history') WHERE name = 'account_id'",
        [],
        |row| row.get(0),
    ))?;
    if has_account_id == 0 {
        let tx = map_sql(connection.unchecked_transaction())?;
        map_sql(tx.execute(
            &format!("CREATE TABLE play_history_by_account ({PLAY_HISTORY_BODY})"),
            [],
        ))?;
        map_sql(tx.execute_batch(
            r#"
            INSERT INTO play_history_by_account (
              account_id, song_key, history_key, last_played_at, play_count, listened_ms, source
            )
            SELECT '', song_key, history_key, last_played_at, play_count, listened_ms, source
            FROM play_history;
            DROP TABLE play_history;
            ALTER TABLE play_history_by_account RENAME TO play_history;
            "#,
        ))?;
        map_sql(tx.commit())?;
    }
    // 旧库重建前没有这个索引；新库由这里统一建，保证迁移后查询有账号维度索引。
    map_sql(connection.execute(
        "CREATE INDEX IF NOT EXISTS idx_play_history_account_last_played \
         ON play_history(account_id, last_played_at DESC)",
        [],
    ))?;
    Ok(())
}

/// 终身累计表按账号隔离，并保留首启回填行为：
/// 本特性早期版本只把时长写进 play_history，首次建表时用历史条目之和作为起点，
/// 避免升级后统计卡回落为 0。旧版单行表（id = 1）重建为空账号行，由 adopt 归属。
fn ensure_listen_totals(connection: &Connection) -> NativeResult<()> {
    let has_account_id: i64 = map_sql(connection.query_row(
        "SELECT COUNT(*) FROM pragma_table_info('listen_totals') WHERE name = 'account_id'",
        [],
        |row| row.get(0),
    ))?;
    if has_account_id == 0 {
        let legacy: i64 = map_sql(
            connection
                .query_row(
                    "SELECT listened_ms FROM listen_totals WHERE id = 1",
                    [],
                    |row| row.get(0),
                )
                .optional(),
        )?
        .unwrap_or(0);
        let tx = map_sql(connection.unchecked_transaction())?;
        map_sql(tx.execute_batch(
            r#"
            DROP TABLE IF EXISTS listen_totals;
            CREATE TABLE listen_totals (
              account_id TEXT PRIMARY KEY,
              listened_ms INTEGER NOT NULL DEFAULT 0
            );
            "#,
        ))?;
        map_sql(tx.execute(
            "INSERT INTO listen_totals (account_id, listened_ms) VALUES ('', ?)",
            params![legacy],
        ))?;
        map_sql(tx.commit())?;
    }
    let existing: i64 =
        map_sql(connection.query_row("SELECT COUNT(*) FROM listen_totals", [], |row| row.get(0)))?;
    if existing == 0 {
        let seeded: i64 = map_sql(connection.query_row(
            "SELECT COALESCE(SUM(listened_ms), 0) FROM play_history",
            [],
            |row| row.get(0),
        ))?;
        map_sql(connection.execute(
            "INSERT INTO listen_totals (account_id, listened_ms) VALUES ('', ?)",
            params![seeded],
        ))?;
    }
    Ok(())
}

fn parse_json(value: &str) -> NativeResult<Value> {
    map_json(serde_json::from_str(value))
}

fn parse_payload(value: &str) -> NativeResult<Map<String, Value>> {
    match parse_json(value)? {
        Value::Object(map) => Ok(map),
        _ => Err(err("Storage payload must be a JSON object")),
    }
}

fn parse_array(value: &str) -> NativeResult<Vec<Value>> {
    match parse_json(value)? {
        Value::Array(values) => Ok(values),
        _ => Err(err("SQLite parameters must be a JSON array")),
    }
}

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn decode_hex_blob(value: &str) -> NativeResult<Vec<u8>> {
    let bytes = value.as_bytes();
    if bytes.len() % 2 != 0 {
        return Err(err("SQLite hex blob parameter must have an even length"));
    }

    let mut output = Vec::with_capacity(bytes.len() / 2);
    for pair in bytes.chunks_exact(2) {
        let high = hex_nibble(pair[0])
            .ok_or_else(|| err("SQLite hex blob parameter contains invalid characters"))?;
        let low = hex_nibble(pair[1])
            .ok_or_else(|| err("SQLite hex blob parameter contains invalid characters"))?;
        output.push((high << 4) | low);
    }
    Ok(output)
}

fn json_to_sql_value(value: &Value) -> NativeResult<SqlValue> {
    match value {
        Value::Null => Ok(SqlValue::Null),
        Value::Bool(value) => Ok(SqlValue::Integer(if *value { 1 } else { 0 })),
        Value::Number(value) => {
            if let Some(value) = value.as_i64() {
                Ok(SqlValue::Integer(value))
            } else if let Some(value) = value.as_u64() {
                i64::try_from(value)
                    .map(SqlValue::Integer)
                    .map_err(|_| err("SQLite integer parameter is out of range"))
            } else if let Some(value) = value.as_f64() {
                Ok(SqlValue::Real(value))
            } else {
                Err(err("Invalid SQLite number parameter"))
            }
        }
        Value::String(value) => Ok(SqlValue::Text(value.clone())),
        Value::Object(map) => {
            let value_type = map.get("type").and_then(Value::as_str).unwrap_or_default();
            let data = map.get("data").and_then(Value::as_str).unwrap_or_default();
            if value_type.eq_ignore_ascii_case("hex") {
                return Ok(SqlValue::Blob(decode_hex_blob(data)?));
            }
            Err(err(
                "SQLite object parameters only support { type: \"hex\", data } blobs",
            ))
        }
        _ => Err(err(
            "SQLite parameters only support string, number, boolean, null, and hex blobs",
        )),
    }
}

fn parse_sql_params(params_json: Option<String>) -> NativeResult<Vec<SqlValue>> {
    let values = match params_json {
        Some(value) if !value.trim().is_empty() => parse_array(&value)?,
        _ => Vec::new(),
    };
    values.iter().map(json_to_sql_value).collect()
}

fn value_ref_to_json(value: ValueRef<'_>) -> Value {
    match value {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(value) => json!(value),
        ValueRef::Real(value) => json!(value),
        ValueRef::Text(value) => json!(String::from_utf8_lossy(value).to_string()),
        ValueRef::Blob(value) => {
            let hex = value
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect::<String>();
            json!({ "type": "hex", "data": hex })
        }
    }
}

fn configure_plugin_connection(
    connection: &Connection,
    busy_timeout_ms: u64,
    read_only: bool,
) -> NativeResult<()> {
    map_sql(connection.busy_timeout(Duration::from_millis(busy_timeout_ms)))?;
    if read_only {
        map_sql(connection.execute_batch(
            r#"
            PRAGMA foreign_keys = ON;
            PRAGMA temp_store = MEMORY;
            "#,
        ))
    } else {
        map_sql(connection.execute_batch(
            r#"
            PRAGMA journal_mode = WAL;
            PRAGMA foreign_keys = ON;
            PRAGMA synchronous = NORMAL;
            PRAGMA temp_store = MEMORY;
            "#,
        ))
    }
}

fn with_plugin_connection<T>(
    database_id: &str,
    callback: impl FnOnce(&Connection) -> NativeResult<T>,
) -> NativeResult<T> {
    let guard = PLUGIN_DATABASES
        .lock()
        .map_err(|error| err(format!("Plugin database lock failed: {error}")))?;
    let connection = guard
        .get(database_id)
        .ok_or_else(|| err("Plugin SQLite database is not open"))?;
    callback(connection)
}

fn with_plugin_connection_mut<T>(
    database_id: &str,
    callback: impl FnOnce(&mut Connection) -> NativeResult<T>,
) -> NativeResult<T> {
    let mut guard = PLUGIN_DATABASES
        .lock()
        .map_err(|error| err(format!("Plugin database lock failed: {error}")))?;
    let connection = guard
        .get_mut(database_id)
        .ok_or_else(|| err("Plugin SQLite database is not open"))?;
    callback(connection)
}

fn plugin_sqlite_query_rows(
    connection: &Connection,
    sql: &str,
    params: Vec<SqlValue>,
    limit: i64,
) -> NativeResult<String> {
    let mut statement = map_sql(connection.prepare(sql))?;
    let column_names = statement
        .column_names()
        .into_iter()
        .map(str::to_string)
        .collect::<Vec<_>>();
    let mut rows = map_sql(statement.query(params_from_iter(params)))?;
    let mut result_rows = Vec::new();
    let mut row_count = 0_i64;
    let mut truncated = false;

    while let Some(row) = map_sql(rows.next())? {
        if row_count >= limit {
            truncated = true;
            break;
        }
        let mut result_row = Map::new();
        for (index, name) in column_names.iter().enumerate() {
            result_row.insert(
                name.clone(),
                value_ref_to_json(map_sql(row.get_ref(index))?),
            );
        }
        result_rows.push(Value::Object(result_row));
        row_count += 1;
    }

    Ok(json!({
        "rows": result_rows,
        "rowCount": row_count,
        "truncated": truncated
    })
    .to_string())
}

fn json_string(value: &Value) -> Option<String> {
    match value {
        Value::String(value) => Some(value.clone()),
        Value::Number(value) => Some(value.to_string()),
        Value::Bool(value) => Some(value.to_string()),
        _ => None,
    }
}

fn string_prop(map: &Map<String, Value>, key: &str, fallback: &str) -> String {
    map.get(key)
        .and_then(json_string)
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| fallback.to_string())
}

fn optional_string_prop(map: &Map<String, Value>, key: &str) -> Option<String> {
    map.get(key)
        .and_then(json_string)
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn int_prop(map: &Map<String, Value>, key: &str, fallback: i64) -> i64 {
    match map.get(key) {
        Some(Value::Number(value)) => value
            .as_i64()
            .or_else(|| value.as_u64().and_then(|value| i64::try_from(value).ok()))
            .or_else(|| value.as_f64().map(|value| value.floor() as i64))
            .unwrap_or(fallback),
        Some(Value::String(value)) => value.parse::<i64>().unwrap_or(fallback),
        _ => fallback,
    }
}

fn bool_prop(map: &Map<String, Value>, key: &str, fallback: bool) -> bool {
    match map.get(key) {
        Some(Value::Bool(value)) => *value,
        Some(Value::Number(value)) => value.as_i64().unwrap_or(0) != 0,
        Some(Value::String(value)) => value == "true" || value == "1",
        _ => fallback,
    }
}

fn array_strings(value: Option<&Value>) -> Vec<String> {
    match value {
        Some(Value::Array(values)) => values
            .iter()
            .filter_map(json_string)
            .filter(|value| !value.is_empty())
            .collect(),
        _ => Vec::new(),
    }
}

fn object_or_empty(value: Option<&Value>) -> Value {
    match value {
        Some(Value::Object(_)) => value.cloned().unwrap_or_else(|| json!({})),
        _ => json!({}),
    }
}

fn normalize_queue_usage(value: Option<&Value>) -> BTreeMap<String, i64> {
    let mut usage = BTreeMap::new();
    if let Some(Value::Object(map)) = value {
        for (account, last_used) in map {
            let account = account.trim();
            let Some(last_used) = last_used.as_i64() else {
                continue;
            };
            if account.is_empty() || last_used <= 0 {
                continue;
            }
            usage.insert(account.to_string(), last_used);
        }
    }
    usage
}

fn normalize_queue(value: &Value) -> QueueData {
    let map = value.as_object().cloned().unwrap_or_default();
    let current_track_id = match map.get("currentTrackId") {
        Some(Value::Null) | None => None,
        Some(value) => json_string(value).filter(|value| !value.is_empty()),
    };
    let songs = match map.get("songs") {
        Some(Value::Array(songs)) => songs.clone(),
        _ => Vec::new(),
    };

    QueueData {
        id: string_prop(&map, "id", DEFAULT_PLAYBACK_QUEUE_ID),
        title: string_prop(&map, "title", "播放列表"),
        subtitle: string_prop(&map, "subtitle", ""),
        cover_url: string_prop(&map, "coverUrl", ""),
        queue_type: string_prop(&map, "type", "default"),
        songs,
        filtered_invalid_count: int_prop(&map, "filteredInvalidCount", 0).max(0),
        queued_next_track_ids: array_strings(map.get("queuedNextTrackIds")),
        current_track_id,
        created_at: int_prop(&map, "createdAt", now_ms()),
        updated_at: int_prop(&map, "updatedAt", now_ms()),
        dynamic: bool_prop(&map, "dynamic", false),
        meta: object_or_empty(map.get("meta")),
        usage_by_account: normalize_queue_usage(map.get("usageByAccount")),
    }
}

fn queue_from_payload(payload: &Map<String, Value>) -> NativeResult<QueueData> {
    let queue = payload
        .get("queue")
        .ok_or_else(|| err("Storage payload is missing queue"))?;
    Ok(normalize_queue(queue))
}

fn selection_from_payload(payload: &Map<String, Value>) -> (String, String) {
    let active_queue_id = optional_string_prop(payload, "activeQueueId")
        .unwrap_or_else(|| DEFAULT_PLAYBACK_QUEUE_ID.to_string());
    let last_non_fm_queue_id = optional_string_prop(payload, "lastNonFmQueueId")
        .unwrap_or_else(|| active_queue_id.clone());
    (active_queue_id, last_non_fm_queue_id)
}

fn ok_json() -> String {
    r#"{"ok":true}"#.to_string()
}

fn parse_json_fallback(value: &str, fallback: Value) -> Value {
    serde_json::from_str(value).unwrap_or(fallback)
}

/// 将正十进制整数字符串规范为无前导零表示；非纯数字或全零返回 None。
/// 不经过数值类型转换，保证超出 2^53 甚至 u64 打印范围的版本号字符串不丢精度。
fn positive_decimal_text(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let stripped = trimmed.trim_start_matches('0');
    if stripped.is_empty() {
        None
    } else {
        Some(stripped.to_string())
    }
}

/// 严格解析 JSON 值中的正十进制版本号（对齐 TS 侧统一契约）：
/// 字符串走 positive_decimal_text；数字仅接受正整数，浮点需为有限正整数且小于 1e21
/// （避免科学计数法格式被误当成十进制版本号）；布尔等其它类型一律拒绝。
fn positive_decimal_value(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::String(text) => positive_decimal_text(text),
        Value::Number(number) => {
            if let Some(value) = number.as_u64() {
                return (value > 0).then(|| value.to_string());
            }
            if let Some(value) = number.as_i64() {
                return (value > 0).then(|| value.to_string());
            }
            let value = number.as_f64()?;
            if !value.is_finite() || value <= 0.0 || value.fract() != 0.0 || value >= 1e21 {
                return None;
            }
            positive_decimal_text(&format!("{value}"))
        }
        _ => None,
    }
}

/// 取本地文件路径（对齐 TS localPathText）：依次读取 local_path、localPath，
/// 仅接受非空白字符串并返回 trim 后的路径；纯空白不视为本地文件。
fn local_path_text(map: &Map<String, Value>) -> Option<String> {
    ["local_path", "localPath"]
        .iter()
        .find_map(|key| match map.get(*key) {
            Some(Value::String(text)) if !text.trim().is_empty() => Some(text.trim().to_string()),
            _ => None,
        })
}

/// 读取字符串或数字文本属性并 trim（布尔等其它类型忽略），空字符串返回 None。
/// 用于 hash / identity id 等分组字段，避免布尔值被序列化成 "true" 参与分组。
fn text_or_number_prop(map: &Map<String, Value>, key: &str) -> Option<String> {
    match map.get(key)? {
        Value::String(text) => {
            let trimmed = text.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_string())
        }
        Value::Number(number) => Some(number.to_string()),
        _ => None,
    }
}

/// 曲库版本标识（对齐 TS songVersionId）：song_id → metadata.cloud_source.song_id → 正十进制 mixSongId → 正十进制 id。
/// 仅接受十进制正整数（剔除前导零），非数字 mixSongId 不进入 mx: 命名空间。
fn song_version_key_id(map: &Map<String, Value>) -> Option<String> {
    if let Some(explicit) = positive_decimal_value(map.get("song_id")) {
        return Some(explicit);
    }
    let cloud_id = map
        .get("metadata")
        .and_then(Value::as_object)
        .and_then(|meta| meta.get("cloud_source"))
        .and_then(Value::as_object)
        .and_then(|cloud| positive_decimal_value(cloud.get("song_id")));
    if cloud_id.is_some() {
        return cloud_id;
    }
    if let Some(mix_id) = positive_decimal_value(map.get("mixSongId")) {
        return Some(mix_id);
    }
    positive_decimal_value(map.get("id"))
}

/// 目录补全标识（对齐 TS catalogCompletionId）：私有插件源与本地文件不对应公开曲库条目。
fn catalog_completion_key_id(map: &Map<String, Value>) -> Option<String> {
    let non_empty_str = |value: Option<&Value>| matches!(value, Some(Value::String(text)) if !text.trim().is_empty());
    if non_empty_str(map.get("pluginSource")) {
        return None;
    }
    if let Some(meta) = map.get("metadata").and_then(Value::as_object) {
        if non_empty_str(meta.get("plugin_source")) {
            return None;
        }
    }
    if local_path_text(map).is_some() {
        return None;
    }
    song_version_key_id(map)
}

fn normalize_song_key(song: &Value) -> String {
    let map = song.as_object().cloned().unwrap_or_default();
    // 本地文件优先按路径区分（对齐 Next stableKey），不与同 hash 曲目合并成一行。
    if let Some(path) = local_path_text(&map) {
        return format!("path:{path}");
    }
    // 私有插件源不走 mx: 曲库版本主键（见 catalog_completion_key_id），
    // 避免与曲库同号 MixSongID 共用 songs 主键互相覆盖 payload_json 或串改队列恢复内容。
    if let Some(version_id) = catalog_completion_key_id(&map) {
        return format!("mx:{version_id}");
    }

    let hash = text_or_number_prop(&map, "hash")
        .unwrap_or_default()
        .to_lowercase();
    if !hash.is_empty() {
        return format!("hash:{hash}");
    }

    let file_id = optional_string_prop(&map, "fileId").unwrap_or_default();
    if !file_id.is_empty() {
        return format!("file:{file_id}");
    }

    format!(
        "id:{}",
        optional_string_prop(&map, "id").unwrap_or_default()
    )
}

fn song_field(song: &Value, primary: &str, secondary: Option<&str>) -> String {
    let map = song.as_object().cloned().unwrap_or_default();
    optional_string_prop(&map, primary)
        .or_else(|| secondary.and_then(|key| optional_string_prop(&map, key)))
        .unwrap_or_default()
}

fn song_duration(song: &Value) -> i64 {
    let map = song.as_object().cloned().unwrap_or_default();
    int_prop(&map, "duration", 0).max(0)
}

fn history_key_for_song(song: &Value, played_at: i64) -> String {
    let map = song.as_object().cloned().unwrap_or_default();
    let explicit_version =
        optional_string_prop(&map, "song_id").and_then(|value| positive_decimal_text(&value));
    let mxid = explicit_version
        .or_else(|| optional_string_prop(&map, "mixSongId"))
        .or_else(|| optional_string_prop(&map, "fileId"))
        .or_else(|| optional_string_prop(&map, "id"))
        .unwrap_or_else(|| "0".to_string());
    format!("{mxid}:{played_at}")
}

fn upsert_queue(
    tx: &Transaction<'_>,
    queue: &QueueData,
    active: bool,
    last_non_fm: bool,
) -> NativeResult<()> {
    let queued_next_track_ids_json = map_json(serde_json::to_string(&queue.queued_next_track_ids))?;
    let meta_json = map_json(serde_json::to_string(&queue.meta))?;
    map_sql(tx.execute(
        r#"
        INSERT INTO playback_queues (
          id, title, subtitle, cover_url, type, active, last_non_fm, current_track_id,
          filtered_invalid_count, queued_next_track_ids_json, dynamic, meta_json, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title,
          subtitle = excluded.subtitle,
          cover_url = excluded.cover_url,
          type = excluded.type,
          active = excluded.active,
          last_non_fm = excluded.last_non_fm,
          current_track_id = excluded.current_track_id,
          filtered_invalid_count = excluded.filtered_invalid_count,
          queued_next_track_ids_json = excluded.queued_next_track_ids_json,
          dynamic = excluded.dynamic,
          meta_json = excluded.meta_json,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at
        "#,
        params![
            queue.id,
            queue.title,
            queue.subtitle,
            queue.cover_url,
            queue.queue_type,
            if active { 1 } else { 0 },
            if last_non_fm { 1 } else { 0 },
            queue.current_track_id,
            queue.filtered_invalid_count,
            queued_next_track_ids_json,
            if queue.dynamic { 1 } else { 0 },
            meta_json,
            queue.created_at,
            queue.updated_at
        ],
    ))?;
    // 使用记录按账号独立存储：只做逐账号 upsert，不再整份删除重写。
    // 整份回写会让旧快照/其他窗口的写入覆盖掉对方刚记录的使用序号；
    // 以 last_used 取最大值合并，保证同一账号的“最近常听”顺序只前进不后退。
    // 记录的生命周期跟随队列（删除队列时由外键级联清理）。
    for (account, last_used) in &queue.usage_by_account {
        map_sql(tx.execute(
            r#"
            INSERT INTO playback_queue_usage (queue_id, account_id, last_used) VALUES (?, ?, ?)
            ON CONFLICT(queue_id, account_id) DO UPDATE SET
              last_used = MAX(last_used, excluded.last_used)
            "#,
            params![queue.id, account, last_used],
        ))?;
    }
    Ok(())
}

fn update_queue_flags(
    tx: &Transaction<'_>,
    active_queue_id: &str,
    last_non_fm_queue_id: &str,
) -> NativeResult<()> {
    map_sql(tx.execute(
        r#"
        UPDATE playback_queues
        SET active = CASE WHEN id = ? THEN 1 ELSE 0 END,
            last_non_fm = CASE WHEN id = ? THEN 1 ELSE 0 END
        "#,
        params![active_queue_id, last_non_fm_queue_id],
    ))?;
    Ok(())
}

fn upsert_song(tx: &Transaction<'_>, song: &Value, now: i64) -> NativeResult<String> {
    let song_key = normalize_song_key(song);
    let payload_json = map_json(serde_json::to_string(song))?;
    map_sql(tx.execute(
        r#"
        INSERT INTO songs (
          song_key, source_id, hash, title, artist, album, cover_url, duration, payload_json, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(song_key) DO UPDATE SET
          source_id = excluded.source_id,
          hash = excluded.hash,
          title = excluded.title,
          artist = excluded.artist,
          album = excluded.album,
          cover_url = excluded.cover_url,
          duration = excluded.duration,
          payload_json = excluded.payload_json,
          updated_at = excluded.updated_at
        "#,
        params![
            song_key,
            song_field(song, "id", None),
            song_field(song, "hash", None),
            song_field(song, "title", Some("name")),
            song_field(song, "artist", None),
            song_field(song, "album", Some("albumName")),
            song_field(song, "coverUrl", Some("cover")),
            song_duration(song),
            payload_json,
            now
        ],
    ))?;
    Ok(song_key)
}

fn replace_queue_items(tx: &Transaction<'_>, queue_id: &str, songs: &[Value]) -> NativeResult<()> {
    let now = now_ms();
    map_sql(tx.execute(
        "DELETE FROM queue_items WHERE queue_id = ?",
        params![queue_id],
    ))?;
    for (index, song) in songs.iter().enumerate() {
        let song_key = upsert_song(tx, song, now)?;
        map_sql(tx.execute(
            "INSERT INTO queue_items (queue_id, song_key, position, added_at) VALUES (?, ?, ?, ?)",
            params![queue_id, song_key, index as i64, now],
        ))?;
    }
    Ok(())
}

fn append_queue_items(tx: &Transaction<'_>, queue_id: &str, songs: &[Value]) -> NativeResult<()> {
    if songs.is_empty() {
        return Ok(());
    }

    let now = now_ms();
    let mut position: i64 = map_sql(tx.query_row(
        "SELECT COALESCE(MAX(position), -1) + 1 FROM queue_items WHERE queue_id = ?",
        params![queue_id],
        |row| row.get(0),
    ))?;

    for song in songs {
        let song_key = upsert_song(tx, song, now)?;
        map_sql(tx.execute(
            "INSERT INTO queue_items (queue_id, song_key, position, added_at) VALUES (?, ?, ?, ?)",
            params![queue_id, song_key, position, now],
        ))?;
        position += 1;
    }
    Ok(())
}

fn queue_selection(connection: &Connection) -> NativeResult<(String, String)> {
    let mut stmt =
        map_sql(connection.prepare("SELECT id, type, active, last_non_fm FROM playback_queues"))?;
    let rows = map_sql(stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, i64>(2)?,
            row.get::<_, i64>(3)?,
        ))
    }))?;

    let mut values = Vec::new();
    for row in rows {
        values.push(map_sql(row)?);
    }

    let active_queue_id = values
        .iter()
        .find(|(_, _, active, _)| *active == 1)
        .map(|(id, _, _, _)| id.clone())
        .or_else(|| values.first().map(|(id, _, _, _)| id.clone()))
        .unwrap_or_else(|| DEFAULT_PLAYBACK_QUEUE_ID.to_string());

    let last_non_fm_queue_id = values
        .iter()
        .find(|(_, _, _, last_non_fm)| *last_non_fm == 1)
        .map(|(id, _, _, _)| id.clone())
        .or_else(|| {
            values
                .iter()
                .find(|(_, queue_type, _, _)| queue_type != "fm")
                .map(|(id, _, _, _)| id.clone())
        })
        .unwrap_or_else(|| active_queue_id.clone());

    Ok((active_queue_id, last_non_fm_queue_id))
}

fn queue_song_count(connection: &Connection, queue_id: &str) -> NativeResult<i64> {
    map_sql(connection.query_row(
        "SELECT COUNT(*) FROM queue_items WHERE queue_id = ?",
        params![queue_id],
        |row| row.get::<_, i64>(0),
    ))
}

fn queue_usage_json(connection: &Connection, queue_id: &str) -> NativeResult<Value> {
    let mut stmt = map_sql(
        connection
            .prepare("SELECT account_id, last_used FROM playback_queue_usage WHERE queue_id = ?"),
    )?;
    let rows = map_sql(stmt.query_map(params![queue_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
    }))?;
    let mut usage = Map::new();
    for row in rows {
        let (account, last_used) = map_sql(row)?;
        usage.insert(account, json!(last_used));
    }
    Ok(Value::Object(usage))
}

fn hydrate_queue(
    connection: &Connection,
    row: &QueueRow,
    include_songs: bool,
) -> NativeResult<Value> {
    let song_count = queue_song_count(connection, &row.id)?.max(0);
    let songs = if include_songs {
        let mut stmt = map_sql(connection.prepare(
            r#"
            SELECT songs.payload_json
            FROM queue_items
            INNER JOIN songs ON songs.song_key = queue_items.song_key
            WHERE queue_items.queue_id = ?
            ORDER BY queue_items.position ASC
            "#,
        ))?;
        let rows =
            map_sql(stmt.query_map(params![row.id], |song_row| song_row.get::<_, String>(0)))?;
        let mut values = Vec::new();
        for song_row in rows {
            let payload_json = map_sql(song_row)?;
            if let Ok(song) = serde_json::from_str::<Value>(&payload_json) {
                values.push(song);
            }
        }
        values
    } else {
        Vec::new()
    };

    Ok(json!({
        "id": row.id,
        "title": row.title,
        "subtitle": row.subtitle,
        "coverUrl": row.cover_url,
        "type": row.queue_type,
        "songs": songs,
        "songCount": song_count,
        "filteredInvalidCount": row.filtered_invalid_count,
        "queuedNextTrackIds": parse_json_fallback(&row.queued_next_track_ids_json, json!([])),
        "currentTrackId": row.current_track_id,
        "createdAt": row.created_at,
        "updatedAt": row.updated_at,
        "dynamic": row.dynamic == 1,
        "meta": parse_json_fallback(&row.meta_json, json!({})),
        "usageByAccount": queue_usage_json(connection, &row.id)?,
    }))
}

fn all_queue_rows(connection: &Connection) -> NativeResult<Vec<QueueRow>> {
    let mut stmt = map_sql(connection.prepare(
        r#"
        SELECT id, title, subtitle, cover_url, type, active, last_non_fm, current_track_id,
               filtered_invalid_count, queued_next_track_ids_json, dynamic, meta_json,
               created_at, updated_at
        FROM playback_queues
        ORDER BY updated_at DESC, created_at DESC
        "#,
    ))?;
    let rows = map_sql(stmt.query_map([], |row| {
        Ok(QueueRow {
            id: row.get(0)?,
            title: row.get(1)?,
            subtitle: row.get(2)?,
            cover_url: row.get(3)?,
            queue_type: row.get(4)?,
            active: row.get(5)?,
            last_non_fm: row.get(6)?,
            current_track_id: row.get(7)?,
            filtered_invalid_count: row.get(8)?,
            queued_next_track_ids_json: row.get(9)?,
            dynamic: row.get(10)?,
            meta_json: row.get(11)?,
            created_at: row.get(12)?,
            updated_at: row.get(13)?,
        })
    }))?;

    let mut values = Vec::new();
    for row in rows {
        values.push(map_sql(row)?);
    }
    Ok(values)
}

fn snapshot_json(connection: &Connection, hydrate_all_songs: bool) -> NativeResult<String> {
    let rows = all_queue_rows(connection)?;
    let active_queue_id = rows
        .iter()
        .find(|row| row.active == 1)
        .map(|row| row.id.clone())
        .or_else(|| rows.first().map(|row| row.id.clone()))
        .unwrap_or_else(|| DEFAULT_PLAYBACK_QUEUE_ID.to_string());

    let mut queues = Vec::new();
    for row in &rows {
        queues.push(hydrate_queue(
            connection,
            row,
            hydrate_all_songs || row.id == active_queue_id,
        )?);
    }

    let last_non_fm_queue_id = rows
        .iter()
        .find(|row| row.last_non_fm == 1)
        .map(|row| row.id.clone())
        .or_else(|| {
            rows.iter()
                .find(|row| row.queue_type != "fm")
                .map(|row| row.id.clone())
        })
        .unwrap_or_else(|| DEFAULT_PLAYBACK_QUEUE_ID.to_string());

    map_json(serde_json::to_string(&json!({
        "queues": queues,
        "activeQueueId": active_queue_id,
        "lastNonFmQueueId": last_non_fm_queue_id,
    })))
}

fn queue_json_by_id(connection: &Connection, queue_id: &str) -> NativeResult<Option<String>> {
    let row = map_sql(
        connection
            .query_row(
                r#"
                SELECT id, title, subtitle, cover_url, type, active, last_non_fm, current_track_id,
                       filtered_invalid_count, queued_next_track_ids_json, dynamic, meta_json,
                       created_at, updated_at
                FROM playback_queues
                WHERE id = ?
                "#,
                params![queue_id],
                |row| {
                    Ok(QueueRow {
                        id: row.get(0)?,
                        title: row.get(1)?,
                        subtitle: row.get(2)?,
                        cover_url: row.get(3)?,
                        queue_type: row.get(4)?,
                        active: row.get(5)?,
                        last_non_fm: row.get(6)?,
                        current_track_id: row.get(7)?,
                        filtered_invalid_count: row.get(8)?,
                        queued_next_track_ids_json: row.get(9)?,
                        dynamic: row.get(10)?,
                        meta_json: row.get(11)?,
                        created_at: row.get(12)?,
                        updated_at: row.get(13)?,
                    })
                },
            )
            .optional(),
    )?;

    match row {
        Some(row) => Ok(Some(map_json(serde_json::to_string(&hydrate_queue(
            connection, &row, true,
        )?))?)),
        None => Ok(None),
    }
}

fn history_entry_from_row(
    history_key: String,
    last_played_at: i64,
    play_count: i64,
    listened_ms: i64,
    source: i64,
    payload_json: String,
) -> Value {
    let mut song = parse_json_fallback(&payload_json, json!({}));
    if let Value::Object(song_map) = &mut song {
        song_map.insert("historyKey".to_string(), Value::String(history_key.clone()));
        song_map.insert(
            "lastPlayedAt".to_string(),
            Value::Number(last_played_at.into()),
        );
        song_map.insert("playCount".to_string(), Value::Number(play_count.into()));
        song_map.insert("listenedMs".to_string(), Value::Number(listened_ms.into()));
    }
    json!({
        "song": song,
        "lastPlayedAt": last_played_at,
        "playCount": play_count,
        "listenedMs": listened_ms,
        "source": source,
        "historyKey": history_key,
    })
}

fn history_entries_json(
    connection: &Connection,
    account_id: &str,
    offset: i64,
    limit: i64,
) -> NativeResult<String> {
    let safe_offset = offset.max(0);
    let safe_limit = limit.clamp(1, 5000);
    let mut stmt = map_sql(connection.prepare(
        r#"
        SELECT play_history.history_key, play_history.last_played_at,
               play_history.play_count, play_history.listened_ms, play_history.source,
               songs.payload_json
        FROM play_history
        INNER JOIN songs ON songs.song_key = play_history.song_key
        WHERE play_history.account_id = ?
        ORDER BY play_history.last_played_at DESC
        LIMIT ? OFFSET ?
        "#,
    ))?;
    let rows = map_sql(
        stmt.query_map(params![account_id, safe_limit, safe_offset], |row| {
            Ok(history_entry_from_row(
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
                row.get(5)?,
            ))
        }),
    )?;

    let mut entries = Vec::new();
    for row in rows {
        entries.push(map_sql(row)?);
    }
    map_json(serde_json::to_string(&entries))
}

fn history_entry_json_by_song_key(
    connection: &Connection,
    account_id: &str,
    song_key: &str,
) -> NativeResult<Option<String>> {
    let entry = map_sql(
        connection
            .query_row(
                r#"
                SELECT play_history.history_key, play_history.last_played_at,
                       play_history.play_count, play_history.listened_ms, play_history.source,
                       songs.payload_json
                FROM play_history
                INNER JOIN songs ON songs.song_key = play_history.song_key
                WHERE play_history.account_id = ? AND play_history.song_key = ?
                "#,
                params![account_id, song_key],
                |row| {
                    Ok(history_entry_from_row(
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                    ))
                },
            )
            .optional(),
    )?;

    match entry {
        Some(entry) => Ok(Some(map_json(serde_json::to_string(&entry))?)),
        None => Ok(None),
    }
}

fn prune_history(tx: &Transaction<'_>, account_id: &str, max_entries: i64) -> NativeResult<()> {
    let safe_max = max_entries.clamp(1, 5000);
    map_sql(tx.execute(
        r#"
        DELETE FROM play_history
        WHERE account_id = ? AND song_key NOT IN (
          SELECT song_key FROM play_history
          WHERE account_id = ?
          ORDER BY last_played_at DESC
          LIMIT ?
        )
        "#,
        params![account_id, account_id, safe_max],
    ))?;
    Ok(())
}

fn cleanup_orphan_songs(connection: &Connection) -> NativeResult<()> {
    map_sql(connection.execute(
        r#"
        DELETE FROM songs
        WHERE NOT EXISTS (
          SELECT 1 FROM queue_items
          WHERE queue_items.song_key = songs.song_key
        )
        AND NOT EXISTS (
          SELECT 1 FROM play_history
          WHERE play_history.song_key = songs.song_key
        )
        "#,
        [],
    ))?;
    Ok(())
}

#[napi]
pub fn initialize(database_path: String) -> NativeResult<()> {
    let connection = map_sql(Connection::open(database_path))?;
    ensure_schema(&connection)?;
    ensure_play_history_columns(&connection)?;
    ensure_play_history_accounts(&connection)?;
    ensure_listen_totals(&connection)?;
    cleanup_orphan_songs(&connection)?;
    let mut guard = DATABASE
        .lock()
        .map_err(|error| err(format!("Database lock failed: {error}")))?;
    *guard = Some(connection);
    Ok(())
}

#[napi]
pub fn close() {
    if let Ok(mut guard) = DATABASE.lock() {
        *guard = None;
    }
}

#[napi]
pub fn kv_get(key: String) -> NativeResult<Option<String>> {
    with_connection(|connection| {
        map_sql(
            connection
                .query_row(
                    "SELECT value_json FROM app_kv WHERE key = ?",
                    params![key],
                    |row| row.get::<_, String>(0),
                )
                .optional(),
        )
    })
}

#[napi]
pub fn kv_set(key: String, value_json: String) -> NativeResult<()> {
    with_connection(|connection| {
        map_sql(connection.execute(
            r#"
            INSERT INTO app_kv (key, value_json, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET
              value_json = excluded.value_json,
              updated_at = excluded.updated_at
            "#,
            params![key, value_json, now_ms()],
        ))?;
        Ok(())
    })
}

#[napi]
pub fn kv_apply_batch(mutations_json: String) -> NativeResult<()> {
    let mutations = parse_array(&mutations_json)?;
    if mutations.len() > 100 {
        return Err(err("KV batch cannot contain more than 100 mutations"));
    }

    let mut normalized = Vec::with_capacity(mutations.len());
    for mutation in mutations {
        let object = mutation
            .as_object()
            .ok_or_else(|| err("KV batch mutation must be an object"))?;
        let key = object
            .get("key")
            .and_then(Value::as_str)
            .filter(|key| !key.is_empty())
            .ok_or_else(|| err("KV batch mutation key must be a non-empty string"))?
            .to_string();
        let value_json = match object.get("valueJson") {
            Some(Value::String(value)) => Some(value.clone()),
            Some(Value::Null) => None,
            None => return Err(err("KV batch mutation is missing valueJson")),
            _ => return Err(err("KV batch mutation valueJson must be a string or null")),
        };
        normalized.push((key, value_json));
    }

    with_connection_mut(|connection| {
        let transaction = map_sql(connection.transaction())?;
        let updated_at = now_ms();
        for (key, value_json) in normalized {
            if let Some(value_json) = value_json {
                map_sql(transaction.execute(
                    r#"
                    INSERT INTO app_kv (key, value_json, updated_at)
                    VALUES (?, ?, ?)
                    ON CONFLICT(key) DO UPDATE SET
                      value_json = excluded.value_json,
                      updated_at = excluded.updated_at
                    "#,
                    params![key, value_json, updated_at],
                ))?;
            } else {
                map_sql(transaction.execute("DELETE FROM app_kv WHERE key = ?", params![key]))?;
            }
        }
        map_sql(transaction.commit())?;
        Ok(())
    })
}

#[napi]
pub fn kv_delete(key: String) -> NativeResult<()> {
    with_connection(|connection| {
        map_sql(connection.execute("DELETE FROM app_kv WHERE key = ?", params![key]))?;
        Ok(())
    })
}

#[napi]
pub fn reset_all() -> NativeResult<()> {
    with_connection_mut(|connection| {
        let tx = map_sql(connection.transaction())?;
        map_sql(tx.execute("DELETE FROM play_history", []))?;
        map_sql(tx.execute("DELETE FROM queue_items", []))?;
        map_sql(tx.execute("DELETE FROM playback_queues", []))?;
        map_sql(tx.execute("DELETE FROM songs", []))?;
        map_sql(tx.execute("DELETE FROM app_kv", []))?;
        map_sql(tx.commit())?;
        Ok(())
    })
}

#[napi]
pub fn playback_get_snapshot(hydrate_all_songs: Option<bool>) -> NativeResult<String> {
    with_connection(|connection| snapshot_json(connection, hydrate_all_songs.unwrap_or(false)))
}

#[napi]
pub fn playback_get_queue(payload_json: String) -> NativeResult<Option<String>> {
    let payload = parse_payload(&payload_json)?;
    let queue_id = optional_string_prop(&payload, "queueId").unwrap_or_default();
    if queue_id.is_empty() {
        return Ok(None);
    }

    with_connection(|connection| queue_json_by_id(connection, &queue_id))
}

#[napi]
pub fn playback_replace_queue(payload_json: String) -> NativeResult<String> {
    let payload = parse_payload(&payload_json)?;
    let queue = queue_from_payload(&payload)?;
    let (active_queue_id, last_non_fm_queue_id) = selection_from_payload(&payload);

    with_connection_mut(|connection| {
        let tx = map_sql(connection.transaction())?;
        upsert_queue(
            &tx,
            &queue,
            queue.id == active_queue_id,
            queue.id == last_non_fm_queue_id,
        )?;
        replace_queue_items(&tx, &queue.id, &queue.songs)?;
        update_queue_flags(&tx, &active_queue_id, &last_non_fm_queue_id)?;
        map_sql(tx.commit())?;
        Ok(ok_json())
    })
}

#[napi]
pub fn playback_append_queue_items(payload_json: String) -> NativeResult<String> {
    let payload = parse_payload(&payload_json)?;
    let queue = queue_from_payload(&payload)?;
    let songs = match payload.get("songs") {
        Some(Value::Array(songs)) => songs.clone(),
        _ => Vec::new(),
    };
    let (active_queue_id, last_non_fm_queue_id) = selection_from_payload(&payload);

    with_connection_mut(|connection| {
        let tx = map_sql(connection.transaction())?;
        upsert_queue(
            &tx,
            &queue,
            queue.id == active_queue_id,
            queue.id == last_non_fm_queue_id,
        )?;
        append_queue_items(&tx, &queue.id, &songs)?;
        update_queue_flags(&tx, &active_queue_id, &last_non_fm_queue_id)?;
        map_sql(tx.commit())?;
        Ok(ok_json())
    })
}

#[napi]
pub fn playback_update_queue_meta(payload_json: String) -> NativeResult<String> {
    let payload = parse_payload(&payload_json)?;
    let queue = queue_from_payload(&payload)?;
    let (active_queue_id, last_non_fm_queue_id) = selection_from_payload(&payload);

    with_connection_mut(|connection| {
        let tx = map_sql(connection.transaction())?;
        upsert_queue(
            &tx,
            &queue,
            queue.id == active_queue_id,
            queue.id == last_non_fm_queue_id,
        )?;
        update_queue_flags(&tx, &active_queue_id, &last_non_fm_queue_id)?;
        map_sql(tx.commit())?;
        Ok(ok_json())
    })
}

#[napi]
pub fn playback_clear_queue(payload_json: String) -> NativeResult<String> {
    let payload = parse_payload(&payload_json)?;
    let queue = queue_from_payload(&payload)?;
    let (active_queue_id, last_non_fm_queue_id) = selection_from_payload(&payload);

    with_connection_mut(|connection| {
        let tx = map_sql(connection.transaction())?;
        upsert_queue(
            &tx,
            &queue,
            queue.id == active_queue_id,
            queue.id == last_non_fm_queue_id,
        )?;
        map_sql(tx.execute(
            "DELETE FROM queue_items WHERE queue_id = ?",
            params![queue.id],
        ))?;
        update_queue_flags(&tx, &active_queue_id, &last_non_fm_queue_id)?;
        map_sql(tx.commit())?;
        Ok(ok_json())
    })
}

#[napi]
pub fn playback_remove_queue(payload_json: String) -> NativeResult<String> {
    let payload = parse_payload(&payload_json)?;
    let queue_id = optional_string_prop(&payload, "queueId").unwrap_or_default();

    with_connection_mut(|connection| {
        if !queue_id.is_empty() {
            map_sql(connection.execute(
                "DELETE FROM playback_queues WHERE id = ?",
                params![queue_id],
            ))?;
        }
        snapshot_json(connection, false)
    })
}

#[napi]
pub fn playback_remove_queue_item(payload_json: String) -> NativeResult<String> {
    let payload = parse_payload(&payload_json)?;
    let queue_id = optional_string_prop(&payload, "queueId").unwrap_or_default();
    let song_id = optional_string_prop(&payload, "songId").unwrap_or_default();
    if queue_id.is_empty() || song_id.is_empty() {
        return Ok(ok_json());
    }

    with_connection_mut(|connection| {
        let queue_json = queue_json_by_id(connection, &queue_id)?;
        let Some(queue_json) = queue_json else {
            return Ok(ok_json());
        };
        let mut queue = parse_json(&queue_json)?;
        let queue_map = queue
            .as_object_mut()
            .ok_or_else(|| err("Hydrated queue is not an object"))?;
        if let Some(Value::Array(songs)) = queue_map.get_mut("songs") {
            songs.retain(|song| {
                let map = song.as_object().cloned().unwrap_or_default();
                optional_string_prop(&map, "id").unwrap_or_default() != song_id
            });
        }
        if let Some(value) = payload.get("queuedNextTrackIds") {
            queue_map.insert("queuedNextTrackIds".to_string(), value.clone());
        }
        if let Some(value) = payload.get("currentTrackId") {
            queue_map.insert("currentTrackId".to_string(), value.clone());
        }
        queue_map.insert(
            "updatedAt".to_string(),
            Value::Number(
                (payload
                    .get("updatedAt")
                    .and_then(Value::as_i64)
                    .unwrap_or_else(now_ms))
                .into(),
            ),
        );

        let next_queue = normalize_queue(&queue);
        let (active_queue_id, last_non_fm_queue_id) = queue_selection(connection)?;
        let tx = map_sql(connection.transaction())?;
        upsert_queue(
            &tx,
            &next_queue,
            next_queue.id == active_queue_id,
            next_queue.id == last_non_fm_queue_id,
        )?;
        replace_queue_items(&tx, &next_queue.id, &next_queue.songs)?;
        update_queue_flags(&tx, &active_queue_id, &last_non_fm_queue_id)?;
        map_sql(tx.commit())?;
        Ok(ok_json())
    })
}

#[napi]
pub fn playback_reorder_queue_items(payload_json: String) -> NativeResult<String> {
    let payload = parse_payload(&payload_json)?;
    let queue_id = optional_string_prop(&payload, "queueId").unwrap_or_default();
    if queue_id.is_empty() {
        return Ok(ok_json());
    }

    with_connection_mut(|connection| {
        let queue_json = queue_json_by_id(connection, &queue_id)?;
        let Some(queue_json) = queue_json else {
            return Ok(ok_json());
        };
        let mut queue = parse_json(&queue_json)?;
        let queue_map = queue
            .as_object_mut()
            .ok_or_else(|| err("Hydrated queue is not an object"))?;
        if let Some(Value::Array(songs)) = payload.get("songs") {
            queue_map.insert("songs".to_string(), Value::Array(songs.clone()));
        }
        queue_map.insert(
            "updatedAt".to_string(),
            Value::Number(
                (payload
                    .get("updatedAt")
                    .and_then(Value::as_i64)
                    .unwrap_or_else(now_ms))
                .into(),
            ),
        );

        let next_queue = normalize_queue(&queue);
        let (active_queue_id, last_non_fm_queue_id) = queue_selection(connection)?;
        let tx = map_sql(connection.transaction())?;
        upsert_queue(
            &tx,
            &next_queue,
            next_queue.id == active_queue_id,
            next_queue.id == last_non_fm_queue_id,
        )?;
        replace_queue_items(&tx, &next_queue.id, &next_queue.songs)?;
        update_queue_flags(&tx, &active_queue_id, &last_non_fm_queue_id)?;
        map_sql(tx.commit())?;
        Ok(ok_json())
    })
}

#[napi]
pub fn playback_set_queue_current_track(payload_json: String) -> NativeResult<String> {
    let payload = parse_payload(&payload_json)?;
    let queue_id = optional_string_prop(&payload, "queueId").unwrap_or_default();
    if queue_id.is_empty() {
        return Ok(ok_json());
    }
    let track_id = match payload.get("trackId") {
        Some(Value::Null) | None => None,
        Some(value) => json_string(value).filter(|value| !value.is_empty()),
    };

    with_connection(|connection| {
        map_sql(connection.execute(
            "UPDATE playback_queues SET current_track_id = ?, updated_at = ? WHERE id = ?",
            params![track_id, now_ms(), queue_id],
        ))?;
        Ok(ok_json())
    })
}

#[napi]
pub fn playback_set_active_queue(queue_id: String) -> NativeResult<String> {
    if queue_id.trim().is_empty() {
        return Ok(ok_json());
    }

    with_connection_mut(|connection| {
        let tx = map_sql(connection.transaction())?;
        map_sql(tx.execute("UPDATE playback_queues SET active = 0", []))?;
        map_sql(tx.execute(
            "UPDATE playback_queues SET active = 1 WHERE id = ?",
            params![queue_id],
        ))?;
        map_sql(tx.execute("UPDATE playback_queues SET last_non_fm = 0", []))?;
        map_sql(tx.execute(
            "UPDATE playback_queues SET last_non_fm = 1 WHERE id = ?",
            params![queue_id],
        ))?;
        map_sql(tx.commit())?;
        Ok(ok_json())
    })
}

/// 账号键统一走这里：匿名账号为 "0"（与上游 account 0 语义一致），
/// 空串仅保留给升级前未归属的旧数据，普通读写不得落在空串上。
fn account_from_payload(payload: &Map<String, Value>) -> String {
    let account = optional_string_prop(payload, "accountId").unwrap_or_default();
    let account = account.trim();
    if account.is_empty() {
        "0".to_string()
    } else {
        account.to_string()
    }
}

#[napi]
pub fn history_get_entries(payload_json: Option<String>) -> NativeResult<String> {
    let payload = match payload_json {
        Some(value) if !value.trim().is_empty() => parse_payload(&value)?,
        _ => Map::new(),
    };
    let account = account_from_payload(&payload);
    let offset = int_prop(&payload, "offset", 0);
    let limit = int_prop(&payload, "limit", 500);

    with_connection(|connection| history_entries_json(connection, &account, offset, limit))
}

#[napi]
pub fn history_record_play(payload_json: String) -> NativeResult<String> {
    let payload = parse_payload(&payload_json)?;
    let account = account_from_payload(&payload);
    let song = payload
        .get("song")
        .ok_or_else(|| err("History payload is missing song"))?
        .clone();
    let played_at = int_prop(&payload, "playedAt", now_ms());
    let max_entries = int_prop(&payload, "maxEntries", 500);
    // 官方私 FM 来源位是位掩码（1=搜索、8=最近播放、128=私人FM、256=每日推荐…），
    // 0 表示来源未知；未知来源不覆盖已记录的已知来源。
    let source = int_prop(&payload, "source", 0).clamp(0, 0xffff);
    let history_key = history_key_for_song(&song, played_at);

    with_connection_mut(|connection| {
        let tx = map_sql(connection.transaction())?;
        let song_key = upsert_song(&tx, &song, played_at)?;
        let existing_play_count: Option<i64> = map_sql(
            tx.query_row(
                "SELECT play_count FROM play_history WHERE account_id = ? AND song_key = ?",
                params![account.as_str(), song_key.as_str()],
                |row| row.get(0),
            )
            .optional(),
        )?;
        let play_count = existing_play_count.unwrap_or(0) + 1;
        map_sql(tx.execute(
            r#"
            INSERT INTO play_history (
              account_id, song_key, history_key, last_played_at, play_count, source
            )
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(account_id, song_key) DO UPDATE SET
              history_key = excluded.history_key,
              last_played_at = excluded.last_played_at,
              play_count = excluded.play_count,
              source = CASE
                WHEN excluded.source != 0 THEN excluded.source
                ELSE play_history.source
              END
            "#,
            params![
                account.as_str(),
                song_key.as_str(),
                history_key,
                played_at,
                play_count,
                source
            ],
        ))?;
        prune_history(&tx, &account, max_entries)?;
        cleanup_orphan_songs(&tx)?;
        map_sql(tx.commit())?;
        history_entry_json_by_song_key(connection, &account, &normalize_song_key(&song))?
            .ok_or_else(|| err("History entry was not saved"))
    })
}

#[napi]
pub fn history_add_listen_time(payload_json: String) -> NativeResult<String> {
    let payload = parse_payload(&payload_json)?;
    let account = account_from_payload(&payload);
    let song = payload
        .get("song")
        .ok_or_else(|| err("History payload is missing song"))?;
    // 只接受正时长；单次上限 6 小时纯属防御（正常周期结算远小于此值）
    let listened_ms = int_prop(&payload, "listenedMs", 0).clamp(0, 6 * 60 * 60 * 1000);
    if listened_ms == 0 {
        return Ok(json!({ "ok": true, "updated": 0, "listenedMs": 0 }).to_string());
    }
    let song_key = normalize_song_key(song);

    with_connection_mut(|connection| {
        let tx = map_sql(connection.transaction())?;
        // 条目维度：不做 upsert，条目已被删除/从未记录时 updated = 0，避免「删除后复活」。
        // RETURNING 直接带回累加后的权威总值，前端据此覆盖本地缓存，避免增量漂移。
        let entry_total: Option<i64> = map_sql(
            tx.query_row(
                r#"
                UPDATE play_history
                SET listened_ms = listened_ms + ?
                WHERE account_id = ? AND song_key = ?
                RETURNING listened_ms
                "#,
                params![listened_ms, account.as_str(), song_key.as_str()],
                |row| row.get(0),
            )
            .optional(),
        )?;
        // 终身累计独立于条目：条目被裁剪/删除后，实际听过的时长仍应计入；
        // 累计同样按账号隔离，避免切换账号后统计串号。
        let lifetime_total: i64 = map_sql(tx.query_row(
            r#"
            INSERT INTO listen_totals (account_id, listened_ms) VALUES (?, ?)
            ON CONFLICT(account_id) DO UPDATE SET
              listened_ms = listen_totals.listened_ms + excluded.listened_ms
            RETURNING listened_ms
            "#,
            params![account.as_str(), listened_ms],
            |row| row.get(0),
        ))?;
        map_sql(tx.commit())?;
        let updated = i64::from(entry_total.is_some());
        map_json(serde_json::to_string(&json!({
            "ok": true,
            "updated": updated,
            "listenedMs": entry_total.unwrap_or(0),
            "totalListenedMs": lifetime_total,
        })))
    })
}

#[napi]
pub fn history_get_listen_total(payload_json: Option<String>) -> NativeResult<String> {
    let payload = match payload_json {
        Some(value) if !value.trim().is_empty() => parse_payload(&value)?,
        _ => Map::new(),
    };
    let account = account_from_payload(&payload);
    with_connection(|connection| {
        let total: i64 = map_sql(
            connection
                .query_row(
                    "SELECT listened_ms FROM listen_totals WHERE account_id = ?",
                    params![account.as_str()],
                    |row| row.get(0),
                )
                .optional(),
        )?
        .unwrap_or(0);
        Ok(json!({ "ok": true, "listenedMs": total }).to_string())
    })
}

/// 与 TS historyGroupKey（本机行口径）保持一致的分组键：
/// catalog:<曲库版本号> → audio:<hash> → file:<路径> → identity:<id 或回退键>。
fn history_group_key(song: &Value, fallback_id: &str) -> String {
    let map = song.as_object().cloned().unwrap_or_default();
    if let Some(catalog) = catalog_completion_key_id(&map) {
        return format!("catalog:{catalog}");
    }
    let hash = text_or_number_prop(&map, "hash")
        .unwrap_or_default()
        .to_lowercase();
    if !hash.is_empty() {
        return format!("audio:{hash}");
    }
    if let Some(path) = local_path_text(&map) {
        return format!("file:{path}");
    }
    let id = text_or_number_prop(&map, "id").unwrap_or_default();
    if !id.is_empty() {
        format!("identity:{id}")
    } else {
        format!("identity:{fallback_id}")
    }
}

/// 按分组键定向查询历史 historyKey：在存储进程内筛行，只回传命中分组的键，
/// 避免删除时经 IPC 全量拉取带完整 payload_json 的历史列表。
#[napi]
pub fn history_find_group_keys(payload_json: String) -> NativeResult<String> {
    let payload = parse_payload(&payload_json)?;
    let account = account_from_payload(&payload);
    let groups = array_strings(payload.get("groups"));
    let requested: std::collections::HashSet<&str> = groups.iter().map(String::as_str).collect();
    if requested.is_empty() {
        return map_json(serde_json::to_string(&Vec::<Value>::new()));
    }

    with_connection(|connection| {
        let mut stmt = map_sql(connection.prepare(
            r#"
            SELECT play_history.history_key, songs.payload_json
            FROM play_history
            INNER JOIN songs ON songs.song_key = play_history.song_key
            WHERE play_history.account_id = ?
            ORDER BY play_history.last_played_at DESC
            "#,
        ))?;
        let rows = map_sql(stmt.query_map(params![account.as_str()], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        }))?;
        let mut items = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for row in rows {
            let (history_key, payload_text) = map_sql(row)?;
            let song = parse_json_fallback(&payload_text, json!({}));
            let group = history_group_key(&song, &format!("local:{history_key}"));
            if requested.contains(group.as_str())
                && seen.insert((group.clone(), history_key.clone()))
            {
                items.push(json!({ "group": group, "historyKey": history_key }));
            }
        }
        map_json(serde_json::to_string(&items))
    })
}

#[napi]
pub fn history_remove_entries(payload_json: String) -> NativeResult<String> {
    let payload = parse_payload(&payload_json)?;
    let account = account_from_payload(&payload);
    let keys = array_strings(payload.get("historyKeys"));
    if keys.is_empty() {
        return Ok(ok_json());
    }

    with_connection_mut(|connection| {
        let tx = map_sql(connection.transaction())?;
        for key in keys {
            map_sql(tx.execute(
                "DELETE FROM play_history WHERE account_id = ? AND history_key = ?",
                params![account.as_str(), key],
            ))?;
        }
        cleanup_orphan_songs(&tx)?;
        map_sql(tx.commit())?;
        Ok(ok_json())
    })
}

#[napi]
pub fn history_clear(payload_json: Option<String>) -> NativeResult<String> {
    let payload = match payload_json {
        Some(value) if !value.trim().is_empty() => parse_payload(&value)?,
        _ => Map::new(),
    };
    let account = account_from_payload(&payload);
    with_connection_mut(|connection| {
        let tx = map_sql(connection.transaction())?;
        map_sql(tx.execute(
            "DELETE FROM play_history WHERE account_id = ?",
            params![account.as_str()],
        ))?;
        cleanup_orphan_songs(&tx)?;
        map_sql(tx.commit())?;
        Ok(ok_json())
    })
}

/// 升级迁移：把旧版未归属（account_id = ''）的播放历史与终身累计过户给首次访问的账号。
/// 与上游一致，不猜测归属；区别是本地历史没有服务端副本可回退，所以由第一次实际访问的
/// 账号接住旧数据，而不是让数据直接消失。空账号不参与过户（避免把旧数据误归匿名）。
#[napi]
pub fn history_adopt_legacy(payload_json: Option<String>) -> NativeResult<String> {
    let payload = match payload_json {
        Some(value) if !value.trim().is_empty() => parse_payload(&value)?,
        _ => Map::new(),
    };
    let account = optional_string_prop(&payload, "accountId").unwrap_or_default();
    let account = account.trim();
    if account.is_empty() {
        return Ok(ok_json());
    }
    with_connection_mut(|connection| {
        let tx = map_sql(connection.transaction())?;
        let pending_entries: i64 = map_sql(tx.query_row(
            "SELECT COUNT(*) FROM play_history WHERE account_id = ''",
            [],
            |row| row.get(0),
        ))?;
        if pending_entries > 0 {
            // 合并而不是覆盖：同一首歌如果该账号已经有较新的条目（例如降级后再升级），
            // 累加次数与时长、保留较新的播放时间，history_key 也沿用账号现有条目。
            // source 一并带出，保持与建表迁移、history_record_play 的列清单一致：
            // 未归属旧行（account_id = ''）只由升级迁移产生，普通读写不会落到空账号，
            // 其 source 恒为 0，带上该列不改变过户结果，也无需参与冲突合并。
            map_sql(tx.execute(
                r#"
                INSERT INTO play_history (
                  account_id, song_key, history_key, last_played_at, play_count, listened_ms, source
                )
                SELECT ?, song_key, history_key, last_played_at, play_count, listened_ms, source
                FROM play_history WHERE account_id = ''
                ON CONFLICT(account_id, song_key) DO UPDATE SET
                  listened_ms = play_history.listened_ms + excluded.listened_ms,
                  play_count = play_history.play_count + excluded.play_count,
                  last_played_at = MAX(play_history.last_played_at, excluded.last_played_at)
                "#,
                params![account],
            ))?;
            map_sql(tx.execute("DELETE FROM play_history WHERE account_id = ''", []))?;
        }
        let pending_total: i64 = map_sql(tx.query_row(
            "SELECT COUNT(*) FROM listen_totals WHERE account_id = ''",
            [],
            |row| row.get(0),
        ))?;
        if pending_total > 0 {
            map_sql(tx.execute(
                r#"
                INSERT INTO listen_totals (account_id, listened_ms)
                SELECT ?1, listened_ms FROM listen_totals WHERE account_id = ''
                ON CONFLICT(account_id) DO UPDATE SET
                  listened_ms = listen_totals.listened_ms + excluded.listened_ms
                "#,
                params![account],
            ))?;
            map_sql(tx.execute("DELETE FROM listen_totals WHERE account_id = ''", []))?;
        }
        map_sql(tx.commit())?;
        Ok(ok_json())
    })
}

#[napi]
pub fn plugin_sqlite_open(
    database_id: String,
    database_path: String,
    options_json: Option<String>,
) -> NativeResult<String> {
    let options = match options_json {
        Some(value) if !value.trim().is_empty() => parse_payload(&value)?,
        _ => Map::new(),
    };
    let read_only = bool_prop(&options, "readOnly", false);
    let busy_timeout_ms = int_prop(&options, "busyTimeoutMs", 3000).clamp(100, 30000) as u64;

    let flags = if read_only {
        OpenFlags::SQLITE_OPEN_READ_ONLY
    } else {
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE
    };
    let connection = map_sql(Connection::open_with_flags(database_path, flags))?;
    configure_plugin_connection(&connection, busy_timeout_ms, read_only)?;

    let mut guard = PLUGIN_DATABASES
        .lock()
        .map_err(|error| err(format!("Plugin database lock failed: {error}")))?;
    guard.insert(database_id, connection);
    Ok(ok_json())
}

#[napi]
pub fn plugin_sqlite_close(database_id: String) -> NativeResult<String> {
    let mut guard = PLUGIN_DATABASES
        .lock()
        .map_err(|error| err(format!("Plugin database lock failed: {error}")))?;
    let closed = guard.remove(&database_id).is_some();
    Ok(json!({ "ok": true, "closed": closed }).to_string())
}

#[napi]
pub fn plugin_sqlite_close_by_prefix(prefix: String) -> NativeResult<String> {
    let mut guard = PLUGIN_DATABASES
        .lock()
        .map_err(|error| err(format!("Plugin database lock failed: {error}")))?;
    let keys = guard
        .keys()
        .filter(|key| key.starts_with(&prefix))
        .cloned()
        .collect::<Vec<_>>();
    let closed = keys.len();
    for key in keys {
        guard.remove(&key);
    }
    Ok(json!({ "ok": true, "closed": closed }).to_string())
}

#[napi]
pub fn plugin_sqlite_exec(database_id: String, sql: String) -> NativeResult<String> {
    with_plugin_connection(&database_id, |connection| {
        map_sql(connection.execute_batch(&sql))?;
        Ok(ok_json())
    })
}

#[napi]
pub fn plugin_sqlite_run(
    database_id: String,
    sql: String,
    params_json: Option<String>,
) -> NativeResult<String> {
    let params = parse_sql_params(params_json)?;
    with_plugin_connection(&database_id, |connection| {
        let changes = map_sql(connection.execute(&sql, params_from_iter(params)))?;
        Ok(json!({
            "changes": changes,
            "lastInsertRowid": connection.last_insert_rowid()
        })
        .to_string())
    })
}

#[napi]
pub fn plugin_sqlite_all(
    database_id: String,
    sql: String,
    params_json: Option<String>,
    limit: Option<i64>,
) -> NativeResult<String> {
    let params = parse_sql_params(params_json)?;
    let limit = limit.unwrap_or(1000).clamp(1, 5000);
    with_plugin_connection(&database_id, |connection| {
        plugin_sqlite_query_rows(connection, &sql, params, limit)
    })
}

#[napi]
pub fn plugin_sqlite_transaction(
    database_id: String,
    statements_json: String,
) -> NativeResult<String> {
    let statements = parse_array(&statements_json)?;
    with_plugin_connection_mut(&database_id, |connection| {
        let tx = map_sql(connection.transaction())?;
        for statement in statements {
            let map = statement
                .as_object()
                .ok_or_else(|| err("SQLite transaction statement must be an object"))?;
            let sql = map
                .get("sql")
                .and_then(Value::as_str)
                .ok_or_else(|| err("SQLite transaction statement is missing sql"))?;
            let params = match map.get("params") {
                Some(Value::Array(values)) => values
                    .iter()
                    .map(json_to_sql_value)
                    .collect::<NativeResult<Vec<_>>>()?,
                Some(_) => return Err(err("SQLite transaction params must be an array")),
                None => Vec::new(),
            };
            map_sql(tx.execute(sql, params_from_iter(params)))?;
        }
        map_sql(tx.commit())?;
        Ok(ok_json())
    })
}

#[napi]
pub fn plugin_sqlite_backup(source_path: String, destination_path: String) -> NativeResult<String> {
    let source = map_sql(Connection::open_with_flags(
        source_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    ))?;
    map_sql(source.busy_timeout(Duration::from_secs(30)))?;
    let mut destination = map_sql(Connection::open(destination_path))?;
    let backup = map_sql(Backup::new(&source, &mut destination))?;
    let started_at = Instant::now();
    loop {
        match map_sql(backup.step(128))? {
            StepResult::Done => break,
            StepResult::More => thread::sleep(Duration::from_millis(5)),
            StepResult::Busy | StepResult::Locked => {
                if started_at.elapsed() >= Duration::from_secs(30) {
                    return Err(err(
                        "SQLite backup timed out waiting for the source database",
                    ));
                }
                thread::sleep(Duration::from_millis(25));
            }
            _ => return Err(err("SQLite backup returned an unsupported state")),
        }
    }
    Ok(ok_json())
}

#[cfg(test)]
mod tests {
    use super::{
        close, history_add_listen_time, history_adopt_legacy, history_clear, history_get_entries,
        history_get_listen_total, history_record_play, history_remove_entries, initialize,
        kv_apply_batch, kv_get, kv_set, playback_get_snapshot, playback_remove_queue,
        playback_replace_queue, playback_update_queue_meta, plugin_sqlite_backup,
    };
    use rusqlite::Connection;
    use serde_json::{json, Value};
    use std::fs;
    use std::path::PathBuf;
    use std::sync::{Mutex, MutexGuard};
    use std::time::{SystemTime, UNIX_EPOCH};

    /// 历史相关用例共用全局 DATABASE，必须串行执行避免互相 close/initialize。
    fn test_db_lock() -> MutexGuard<'static, ()> {
        static LOCK: Mutex<()> = Mutex::new(());
        LOCK.lock().unwrap_or_else(|error| error.into_inner())
    }

    fn temp_db_root(prefix: &str) -> PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "echo-sqlite-{prefix}-test-{}-{nonce}",
            std::process::id()
        ));
        fs::create_dir_all(&root).expect("create test directory");
        root
    }

    fn song_payload(mix_song_id: i64) -> String {
        format!(
            r#"{{"id":"{mix_song_id}","mixSongId":{mix_song_id},"name":"Test Song","artist":"Tester","hash":"hash-{mix_song_id}","duration":180}}"#
        )
    }

    fn record_play_payload(mix_song_id: i64, played_at: i64) -> String {
        record_play_payload_for("0", mix_song_id, played_at, 1000)
    }

    fn record_play_payload_for(
        account: &str,
        mix_song_id: i64,
        played_at: i64,
        max_entries: i64,
    ) -> String {
        format!(
            r#"{{"accountId":"{account}","song":{},"playedAt":{played_at},"maxEntries":{max_entries}}}"#,
            song_payload(mix_song_id)
        )
    }

    fn record_play_payload_with_source(
        account: &str,
        mix_song_id: i64,
        played_at: i64,
        source: i64,
    ) -> String {
        format!(
            r#"{{"accountId":"{account}","song":{},"playedAt":{played_at},"maxEntries":1000,"source":{source}}}"#,
            song_payload(mix_song_id)
        )
    }

    fn add_listen_time_payload(mix_song_id: i64, listened_ms: i64) -> String {
        add_listen_time_payload_for("0", mix_song_id, listened_ms)
    }

    fn add_listen_time_payload_for(account: &str, mix_song_id: i64, listened_ms: i64) -> String {
        format!(
            r#"{{"accountId":"{account}","song":{},"listenedMs":{listened_ms}}}"#,
            song_payload(mix_song_id)
        )
    }

    fn history_entries() -> Value {
        history_entries_for("0")
    }

    fn history_entries_for(account: &str) -> Value {
        serde_json::from_str(
            &history_get_entries(Some(format!(r#"{{"accountId":"{account}"}}"#)))
                .expect("read history entries"),
        )
        .expect("history entries json")
    }

    fn listen_total() -> i64 {
        listen_total_for("0")
    }

    fn listen_total_for(account: &str) -> i64 {
        serde_json::from_str::<Value>(
            &history_get_listen_total(Some(format!(r#"{{"accountId":"{account}"}}"#)))
                .expect("read listen total"),
        )
        .expect("listen total json")["listenedMs"]
            .as_i64()
            .unwrap_or(-1)
    }

    /// 写入按账号隔离之前的库结构：单主键 play_history + 单行 listen_totals。
    /// 旧行数据用于验证迁移与 adopt 过户。
    fn write_legacy_history_database(database_path: &std::path::Path) {
        let legacy = Connection::open(database_path).expect("open legacy database");
        legacy
            .execute_batch(
                r#"
                CREATE TABLE songs (
                  song_key TEXT PRIMARY KEY,
                  source_id TEXT,
                  hash TEXT,
                  title TEXT NOT NULL,
                  artist TEXT NOT NULL DEFAULT '',
                  album TEXT NOT NULL DEFAULT '',
                  cover_url TEXT NOT NULL DEFAULT '',
                  duration INTEGER NOT NULL DEFAULT 0,
                  payload_json TEXT NOT NULL,
                  updated_at INTEGER NOT NULL
                );
                CREATE TABLE play_history (
                  song_key TEXT PRIMARY KEY,
                  history_key TEXT NOT NULL UNIQUE,
                  last_played_at INTEGER NOT NULL,
                  play_count INTEGER NOT NULL DEFAULT 1,
                  listened_ms INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE listen_totals (
                  id INTEGER PRIMARY KEY CHECK (id = 1),
                  listened_ms INTEGER NOT NULL DEFAULT 0
                );
                INSERT INTO songs (
                  song_key, source_id, hash, title, artist, album, cover_url,
                  duration, payload_json, updated_at
                ) VALUES (
                  'mx:77', '77', 'hash-77', 'Legacy Song', 'Tester', '', '',
                  180, '{"id":"77","mixSongId":77,"name":"Legacy Song","artist":"Tester"}', 500
                );
                INSERT INTO play_history (
                  song_key, history_key, last_played_at, play_count, listened_ms
                ) VALUES ('mx:77', '77:500', 500, 2, 1_200);
                INSERT INTO listen_totals (id, listened_ms) VALUES (1, 1_200);
                "#,
            )
            .expect("write legacy schema");
    }

    /// 写入账号隔离早期版本的库结构：play_history 已带 account_id，但还没有 source 列。
    /// 用于验证启动时的补列逻辑。
    fn write_account_history_database_without_source(database_path: &std::path::Path) {
        let previous = Connection::open(database_path).expect("open previous database");
        previous
            .execute_batch(
                r#"
                CREATE TABLE songs (
                  song_key TEXT PRIMARY KEY,
                  source_id TEXT,
                  hash TEXT,
                  title TEXT NOT NULL,
                  artist TEXT NOT NULL DEFAULT '',
                  album TEXT NOT NULL DEFAULT '',
                  cover_url TEXT NOT NULL DEFAULT '',
                  duration INTEGER NOT NULL DEFAULT 0,
                  payload_json TEXT NOT NULL,
                  updated_at INTEGER NOT NULL
                );
                CREATE TABLE play_history (
                  account_id TEXT NOT NULL DEFAULT '',
                  song_key TEXT NOT NULL,
                  history_key TEXT NOT NULL,
                  last_played_at INTEGER NOT NULL,
                  play_count INTEGER NOT NULL DEFAULT 1,
                  listened_ms INTEGER NOT NULL DEFAULT 0,
                  PRIMARY KEY (account_id, song_key),
                  UNIQUE (account_id, history_key),
                  FOREIGN KEY (song_key) REFERENCES songs(song_key) ON DELETE CASCADE
                );
                CREATE TABLE listen_totals (
                  account_id TEXT PRIMARY KEY,
                  listened_ms INTEGER NOT NULL DEFAULT 0
                );
                INSERT INTO songs (
                  song_key, source_id, hash, title, artist, album, cover_url,
                  duration, payload_json, updated_at
                ) VALUES (
                  'mx:21', '21', 'hash-21', 'Account Song', 'Tester', '', '',
                  180, '{"id":"21","mixSongId":21,"name":"Account Song","artist":"Tester"}', 900
                );
                INSERT INTO play_history (
                  account_id, song_key, history_key, last_played_at, play_count, listened_ms
                ) VALUES ('101', 'mx:21', '21:900', 900, 4, 3_600);
                INSERT INTO listen_totals (account_id, listened_ms) VALUES ('101', 3_600);
                "#,
            )
            .expect("write previous schema");
    }

    #[test]
    fn plugin_backup_captures_committed_wal_data() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "echo-sqlite-backup-test-{}-{nonce}",
            std::process::id()
        ));
        fs::create_dir_all(&root).expect("create test directory");
        let source_path = root.join("source.sqlite");
        let destination_path = root.join("destination.sqlite");

        {
            let source = Connection::open(&source_path).expect("open source");
            source
                .execute_batch(
                    "PRAGMA journal_mode=WAL;
                     CREATE TABLE values_to_backup (value TEXT NOT NULL);
                     INSERT INTO values_to_backup VALUES ('committed-in-wal');",
                )
                .expect("write source");
            plugin_sqlite_backup(
                source_path.to_string_lossy().into_owned(),
                destination_path.to_string_lossy().into_owned(),
            )
            .expect("create online backup");
        }

        let destination = Connection::open(&destination_path).expect("open destination");
        let value: String = destination
            .query_row("SELECT value FROM values_to_backup", [], |row| row.get(0))
            .expect("read backup");
        assert_eq!(value, "committed-in-wal");
        drop(destination);
        fs::remove_dir_all(root).expect("cleanup test directory");
    }

    #[test]
    fn kv_batch_sets_deletes_and_rejects_partial_mutations() {
        let _guard = test_db_lock();
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "echo-sqlite-kv-batch-test-{}-{nonce}",
            std::process::id()
        ));
        fs::create_dir_all(&root).expect("create test directory");
        let database_path = root.join("storage.sqlite");

        initialize(database_path.to_string_lossy().into_owned()).expect("initialize storage");
        kv_set("settings".to_string(), r#"{"mode":"old"}"#.to_string())
            .expect("write initial settings");
        kv_apply_batch(
            r#"[
                {"key":"settings","valueJson":"{\"mode\":\"system\"}"},
                {"key":"password","valueJson":"\"ciphertext\""}
            ]"#
            .to_string(),
        )
        .expect("apply batch");
        assert_eq!(
            kv_get("settings".to_string()).expect("read settings"),
            Some(r#"{"mode":"system"}"#.to_string())
        );

        let error = kv_apply_batch(
            r#"[
                {"key":"settings","valueJson":"{\"mode\":\"partial\"}"},
                {"key":"password"}
            ]"#
            .to_string(),
        );
        assert!(error.is_err());
        assert_eq!(
            kv_get("settings".to_string()).expect("read unchanged settings"),
            Some(r#"{"mode":"system"}"#.to_string())
        );

        kv_apply_batch(r#"[{"key":"password","valueJson":null}]"#.to_string())
            .expect("delete password");
        assert_eq!(
            kv_get("password".to_string()).expect("read deleted password"),
            None
        );
        close();
        fs::remove_dir_all(root).expect("cleanup test directory");
    }

    #[test]
    fn history_listen_time_accumulates_without_touching_play_count() {
        let _guard = test_db_lock();
        let root = temp_db_root("history-accumulate");
        let database_path = root.join("storage.sqlite");
        initialize(database_path.to_string_lossy().into_owned()).expect("initialize storage");

        history_record_play(record_play_payload(42, 1_000)).expect("record play");
        for expected_total in [1_000_i64, 2_000] {
            let result: Value = serde_json::from_str(
                &history_add_listen_time(add_listen_time_payload(42, 1_000))
                    .expect("add listen time"),
            )
            .expect("add result json");
            assert_eq!(result["updated"].as_i64(), Some(1));
            // RETURNING 带回累加后的权威总值，前端用它覆盖本地缓存
            assert_eq!(result["listenedMs"].as_i64(), Some(expected_total));
        }
        assert_eq!(listen_total(), 2_000);

        let entries = history_entries();
        let entry = entries.as_array().expect("entries array")[0].clone();
        assert_eq!(entry["listenedMs"].as_i64(), Some(2_000));
        // 快照里发音字段与顶层字段同步
        assert_eq!(entry["song"]["listenedMs"].as_i64(), Some(2_000));
        assert_eq!(entry["playCount"].as_i64(), Some(1));

        close();
        fs::remove_dir_all(root).expect("cleanup test directory");
    }

    #[test]
    fn history_listen_time_ignores_unknown_song_and_non_positive_values() {
        let _guard = test_db_lock();
        let root = temp_db_root("history-unknown");
        let database_path = root.join("storage.sqlite");
        initialize(database_path.to_string_lossy().into_owned()).expect("initialize storage");

        let missing: Value = serde_json::from_str(
            &history_add_listen_time(add_listen_time_payload(7, 5_000)).expect("add listen time"),
        )
        .expect("add result json");
        assert_eq!(missing["updated"].as_i64(), Some(0));
        // 条目不存在也要计入终身累计：实际听过的时长不因条目缺失而丢弃
        assert_eq!(missing["totalListenedMs"].as_i64(), Some(5_000));
        assert_eq!(history_entries().as_array().expect("entries").len(), 0);

        history_record_play(record_play_payload(7, 2_000)).expect("record play");
        for listened_ms in [0_i64, -1_000] {
            let result: Value = serde_json::from_str(
                &history_add_listen_time(add_listen_time_payload(7, listened_ms))
                    .expect("add listen time"),
            )
            .expect("add result json");
            assert_eq!(result["updated"].as_i64(), Some(0));
        }
        assert_eq!(history_entries()[0]["listenedMs"].as_i64(), Some(0));
        // 零/负时长不改变终身累计
        assert_eq!(listen_total(), 5_000);

        close();
        fs::remove_dir_all(root).expect("cleanup test directory");
    }

    #[test]
    fn history_record_play_preserves_accumulated_listen_time() {
        let _guard = test_db_lock();
        let root = temp_db_root("history-replay");
        let database_path = root.join("storage.sqlite");
        initialize(database_path.to_string_lossy().into_owned()).expect("initialize storage");

        history_record_play(record_play_payload(9, 3_000)).expect("first play");
        history_add_listen_time(add_listen_time_payload(9, 4_500)).expect("add listen time");
        history_record_play(record_play_payload(9, 4_000)).expect("second play");

        let entries = history_entries();
        let entry = entries.as_array().expect("entries array")[0].clone();
        assert_eq!(entry["playCount"].as_i64(), Some(2));
        assert_eq!(entry["listenedMs"].as_i64(), Some(4_500));
        // 再次记录播放不重复累加终身时长
        assert_eq!(listen_total(), 4_500);

        close();
        fs::remove_dir_all(root).expect("cleanup test directory");
    }

    #[test]
    fn history_record_play_keeps_known_source_and_unknown_does_not_overwrite() {
        let _guard = test_db_lock();
        let root = temp_db_root("history-source");
        let database_path = root.join("storage.sqlite");
        initialize(database_path.to_string_lossy().into_owned()).expect("initialize storage");

        history_record_play(record_play_payload_with_source("0", 61, 1_000, 128))
            .expect("record with source");
        let entry = history_entries().as_array().expect("entries array")[0].clone();
        assert_eq!(entry["source"].as_i64(), Some(128));

        // 未知来源（0）不能把已记录的已知来源覆盖掉
        history_record_play(record_play_payload_with_source("0", 61, 2_000, 0))
            .expect("record without source");
        let entry = history_entries().as_array().expect("entries array")[0].clone();
        assert_eq!(entry["source"].as_i64(), Some(128));

        history_record_play(record_play_payload_with_source("0", 61, 3_000, 2048))
            .expect("record new source");
        let entry = history_entries().as_array().expect("entries array")[0].clone();
        assert_eq!(entry["source"].as_i64(), Some(2048));

        close();
        fs::remove_dir_all(root).expect("cleanup test directory");
    }

    #[test]
    fn initialize_migrates_legacy_history_without_listened_ms_column() {
        let _guard = test_db_lock();
        let root = temp_db_root("history-migrate");
        let database_path = root.join("storage.sqlite");

        {
            // 模拟旧版本数据库：play_history 没有 listened_ms 列
            let legacy = Connection::open(&database_path).expect("open legacy database");
            legacy
                .execute_batch(
                    r#"
                    CREATE TABLE songs (
                      song_key TEXT PRIMARY KEY,
                      source_id TEXT,
                      hash TEXT,
                      title TEXT NOT NULL,
                      artist TEXT NOT NULL DEFAULT '',
                      album TEXT NOT NULL DEFAULT '',
                      cover_url TEXT NOT NULL DEFAULT '',
                      duration INTEGER NOT NULL DEFAULT 0,
                      payload_json TEXT NOT NULL,
                      updated_at INTEGER NOT NULL
                    );
                    CREATE TABLE play_history (
                      song_key TEXT PRIMARY KEY,
                      history_key TEXT NOT NULL UNIQUE,
                      last_played_at INTEGER NOT NULL,
                      play_count INTEGER NOT NULL DEFAULT 1
                    );
                    INSERT INTO songs (
                      song_key, source_id, hash, title, artist, album, cover_url,
                      duration, payload_json, updated_at
                    ) VALUES (
                      'mx:11', '11', 'hash-11', 'Legacy Song', 'Tester', '', '',
                      180, '{"id":"11","mixSongId":11,"name":"Legacy Song","artist":"Tester"}', 500
                    );
                    INSERT INTO play_history (song_key, history_key, last_played_at, play_count)
                    VALUES ('mx:11', '11:500', 500, 3);
                    "#,
                )
                .expect("write legacy schema");
        }

        initialize(database_path.to_string_lossy().into_owned()).expect("migrate storage");
        // 模拟前端首次访问：升级前的旧数据由当前账号接住，之后看不到别账号的历史
        history_adopt_legacy(Some(r#"{"accountId":"0"}"#.to_string())).expect("adopt legacy");
        let entries = history_entries();
        let entry = entries.as_array().expect("entries array")[0].clone();
        assert_eq!(entry["playCount"].as_i64(), Some(3));
        assert_eq!(entry["listenedMs"].as_i64(), Some(0));
        // 老库没有可回填的条目时长，终身累计从 0 起算
        assert_eq!(listen_total(), 0);
        // source 列随迁移补出，老数据回填为 0（来源未知）
        assert_eq!(entry["source"].as_i64(), Some(0));
        close();

        // 再次启动：补列逻辑幂等，不报错也不重置数据
        initialize(database_path.to_string_lossy().into_owned()).expect("reopen storage");
        assert_eq!(history_entries()[0]["listenedMs"].as_i64(), Some(0));
        assert_eq!(history_entries()[0]["source"].as_i64(), Some(0));
        assert_eq!(listen_total(), 0);
        close();

        fs::remove_dir_all(root).expect("cleanup test directory");
    }

    #[test]
    fn initialize_adds_source_column_to_account_isolated_history() {
        let _guard = test_db_lock();
        let root = temp_db_root("history-source-column");
        let database_path = root.join("storage.sqlite");
        write_account_history_database_without_source(&database_path);

        initialize(database_path.to_string_lossy().into_owned()).expect("migrate storage");
        // 旧行原样可读，补出的 source 列按默认值回填为 0（来源未知）
        let entries = history_entries_for("101");
        let entry = entries.as_array().expect("entries array")[0].clone();
        assert_eq!(entry["playCount"].as_i64(), Some(4));
        assert_eq!(entry["listenedMs"].as_i64(), Some(3_600));
        assert_eq!(entry["source"].as_i64(), Some(0));

        // 补列后的表可以正常记录已知来源
        history_record_play(record_play_payload_with_source("101", 21, 1_500, 128))
            .expect("record with source");
        let entries = history_entries_for("101");
        let entry = entries.as_array().expect("entries array")[0].clone();
        assert_eq!(entry["playCount"].as_i64(), Some(5));
        assert_eq!(entry["source"].as_i64(), Some(128));
        close();

        // 再次启动：补列逻辑幂等，不会把已记录的来源重置为 0
        initialize(database_path.to_string_lossy().into_owned()).expect("reopen storage");
        assert_eq!(history_entries_for("101")[0]["source"].as_i64(), Some(128));
        close();

        fs::remove_dir_all(root).expect("cleanup test directory");
    }

    #[test]
    fn history_lifetime_total_survives_prune_removal_and_clear() {
        let _guard = test_db_lock();
        let root = temp_db_root("history-lifetime");
        let database_path = root.join("storage.sqlite");
        initialize(database_path.to_string_lossy().into_owned()).expect("initialize storage");

        history_record_play(record_play_payload(31, 1_000)).expect("record play");
        let first: Value = serde_json::from_str(
            &history_add_listen_time(add_listen_time_payload(31, 1_500)).expect("add listen time"),
        )
        .expect("add result json");
        assert_eq!(first["totalListenedMs"].as_i64(), Some(1_500));

        // 播放新歌触发上限裁剪：旧条目被删，终身累计不受影响
        history_record_play(format!(
            r#"{{"song":{},"playedAt":2000,"maxEntries":1}}"#,
            song_payload(32)
        ))
        .expect("record second play");
        assert_eq!(history_entries().as_array().expect("entries").len(), 1);
        assert_eq!(listen_total(), 1_500);

        // 条目已不存在时仍继续累加终身时长，但不会重建条目
        let after_prune: Value = serde_json::from_str(
            &history_add_listen_time(add_listen_time_payload(31, 500)).expect("add listen time"),
        )
        .expect("add result json");
        assert_eq!(after_prune["updated"].as_i64(), Some(0));
        assert_eq!(after_prune["totalListenedMs"].as_i64(), Some(2_000));

        // 用户手动删除条目同样不影响终身累计
        history_remove_entries(r#"{"historyKeys":["32:2000"]}"#.to_string()).expect("remove entry");
        assert_eq!(history_entries().as_array().expect("entries").len(), 0);
        assert_eq!(listen_total(), 2_000);

        // 清空历史也不清空终身累计
        history_clear(None).expect("clear history");
        assert_eq!(history_entries().as_array().expect("entries").len(), 0);
        assert_eq!(listen_total(), 2_000);

        close();
        fs::remove_dir_all(root).expect("cleanup test directory");
    }

    #[test]
    fn initialize_backfills_lifetime_total_from_existing_entries() {
        let _guard = test_db_lock();
        let root = temp_db_root("history-backfill");
        let database_path = root.join("storage.sqlite");
        initialize(database_path.to_string_lossy().into_owned()).expect("initialize storage");

        history_record_play(record_play_payload(51, 1_000)).expect("record play");
        history_add_listen_time(add_listen_time_payload(51, 2_500)).expect("add listen time");
        assert_eq!(listen_total(), 2_500);
        close();

        {
            // 模拟本特性早期版本：条目已有累计时长，但还没有终身累计行
            let raw = Connection::open(&database_path).expect("open raw database");
            raw.execute("DELETE FROM listen_totals", [])
                .expect("drop lifetime row");
        }

        initialize(database_path.to_string_lossy().into_owned()).expect("reopen storage");
        history_adopt_legacy(Some(r#"{"accountId":"0"}"#.to_string())).expect("adopt legacy");
        // 首启回填用条目之和作为起点，避免升级后统计卡回落
        assert_eq!(listen_total(), 2_500);
        history_add_listen_time(add_listen_time_payload(51, 500)).expect("add listen time");
        assert_eq!(listen_total(), 3_000);

        close();
        fs::remove_dir_all(root).expect("cleanup test directory");
    }

    #[test]
    fn history_and_lifetime_are_isolated_between_accounts() {
        let _guard = test_db_lock();
        let root = temp_db_root("history-accounts");
        let database_path = root.join("storage.sqlite");
        initialize(database_path.to_string_lossy().into_owned()).expect("initialize storage");

        history_record_play(record_play_payload_for("101", 61, 1_000, 1000)).expect("record A");
        history_add_listen_time(add_listen_time_payload_for("101", 61, 2_000)).expect("listen A");
        assert_eq!(history_entries_for("101").as_array().expect("A").len(), 1);
        // 另一账号看不到 A 的历史与终身累计
        assert_eq!(history_entries_for("202").as_array().expect("B").len(), 0);
        assert_eq!(listen_total_for("101"), 2_000);
        assert_eq!(listen_total_for("202"), 0);

        // 两个账号记录同一首歌：各自独立计数，互不覆盖
        history_record_play(record_play_payload_for("202", 61, 1_500, 1000)).expect("record B");
        let a = history_entries_for("101");
        let b = history_entries_for("202");
        assert_eq!(a[0]["playCount"].as_i64(), Some(1));
        assert_eq!(b[0]["playCount"].as_i64(), Some(1));
        assert_eq!(a[0]["lastPlayedAt"].as_i64(), Some(1_000));
        assert_eq!(b[0]["lastPlayedAt"].as_i64(), Some(1_500));

        // A 删除/清空只作用于自己，B 的条目不受影响
        history_remove_entries(r#"{"accountId":"101","historyKeys":["61:1000"]}"#.to_string())
            .expect("remove A");
        assert_eq!(history_entries_for("101").as_array().expect("A").len(), 0);
        assert_eq!(history_entries_for("202").as_array().expect("B").len(), 1);
        history_clear(Some(r#"{"accountId":"101"}"#.to_string())).expect("clear A");
        assert_eq!(history_entries_for("202").as_array().expect("B").len(), 1);
        // 清空 A 不影响 A 自己的终身累计（既有语义），更不影响 B
        assert_eq!(listen_total_for("101"), 2_000);
        assert_eq!(listen_total_for("202"), 0);

        close();
        fs::remove_dir_all(root).expect("cleanup test directory");
    }

    #[test]
    fn legacy_history_adopts_to_first_visiting_account_without_leaking() {
        let _guard = test_db_lock();
        let root = temp_db_root("history-adopt");
        let database_path = root.join("storage.sqlite");
        write_legacy_history_database(&database_path);

        initialize(database_path.to_string_lossy().into_owned()).expect("migrate storage");
        // 未过户前任何账号都读不到旧数据（空账号不参与普通读写）
        assert_eq!(history_entries_for("101").as_array().expect("101").len(), 0);
        assert_eq!(listen_total_for("101"), 0);

        history_adopt_legacy(Some(r#"{"accountId":"101"}"#.to_string())).expect("adopt 101");
        assert_eq!(history_entries_for("101").as_array().expect("101").len(), 1);
        assert_eq!(history_entries_for("101")[0]["playCount"].as_i64(), Some(2));
        assert_eq!(listen_total_for("101"), 1_200);

        // 再次 adopt（换账号）没有旧数据可接，不会把 101 的历史泄露给 202
        history_adopt_legacy(Some(r#"{"accountId":"202"}"#.to_string())).expect("adopt 202");
        assert_eq!(history_entries_for("202").as_array().expect("202").len(), 0);
        assert_eq!(listen_total_for("202"), 0);
        // 重复 adopt 幂等
        history_adopt_legacy(Some(r#"{"accountId":"101"}"#.to_string())).expect("adopt again");
        assert_eq!(history_entries_for("101").as_array().expect("101").len(), 1);
        assert_eq!(listen_total_for("101"), 1_200);

        close();
        fs::remove_dir_all(root).expect("cleanup test directory");
    }

    #[test]
    fn legacy_adoption_merges_with_existing_account_history() {
        let _guard = test_db_lock();
        let root = temp_db_root("history-adopt-merge");
        let database_path = root.join("storage.sqlite");
        write_legacy_history_database(&database_path);

        initialize(database_path.to_string_lossy().into_owned()).expect("migrate storage");
        // 该账号在过户前已有同一首歌的较新条目（例如降级后再升级）
        history_record_play(record_play_payload_for("101", 77, 2_000, 1000))
            .expect("record new entry");
        history_adopt_legacy(Some(r#"{"accountId":"101"}"#.to_string())).expect("adopt 101");

        let entries = history_entries_for("101");
        let entry = entries.as_array().expect("101 entries")[0].clone();
        // 次数/时长累加、播放时间取较新值，不整行覆盖账号现有条目
        assert_eq!(entry["playCount"].as_i64(), Some(3));
        assert_eq!(entry["listenedMs"].as_i64(), Some(1_200));
        assert_eq!(entry["lastPlayedAt"].as_i64(), Some(2_000));
        assert_eq!(entry["historyKey"].as_str(), Some("77:2000"));
        assert_eq!(listen_total_for("101"), 1_200);

        close();
        fs::remove_dir_all(root).expect("cleanup test directory");
    }

    #[test]
    fn playback_queue_usage_is_stored_per_account_and_cascades_on_removal() {
        let _guard = test_db_lock();
        let root = temp_db_root("queue-usage");
        let database_path = root.join("storage.sqlite");
        initialize(database_path.to_string_lossy().into_owned()).expect("initialize storage");

        let queue_payload = |usage: Value| {
            json!({
                "queue": {
                    "id": "queue:playlist:1",
                    "title": "One",
                    "subtitle": "",
                    "coverUrl": "",
                    "type": "playlist",
                    "songs": [],
                    "filteredInvalidCount": 0,
                    "queuedNextTrackIds": [],
                    "currentTrackId": null,
                    "createdAt": 1,
                    "updatedAt": 2,
                    "dynamic": false,
                    "meta": {},
                    "usageByAccount": usage,
                },
                "activeQueueId": "queue:playlist:1",
                "lastNonFmQueueId": "queue:playlist:1",
            })
            .to_string()
        };
        let snapshot_queue = || -> Value {
            let snapshot: Value = serde_json::from_str(
                &playback_get_snapshot(Some(true)).expect("read playback snapshot"),
            )
            .expect("snapshot json");
            snapshot["queues"].as_array().expect("queues")[0].clone()
        };

        playback_replace_queue(queue_payload(json!({"101": 7, "202": 9}))).expect("replace queue");
        let queue = snapshot_queue();
        assert_eq!(queue["usageByAccount"]["101"].as_i64(), Some(7));
        assert_eq!(queue["usageByAccount"]["202"].as_i64(), Some(9));

        // 账号 101 重新使用后只更新自己的序号，另一个账号保持不变
        playback_update_queue_meta(queue_payload(json!({"101": 11, "202": 9})))
            .expect("update queue meta");
        let queue = snapshot_queue();
        assert_eq!(queue["usageByAccount"]["101"].as_i64(), Some(11));
        assert_eq!(queue["usageByAccount"]["202"].as_i64(), Some(9));

        // 旧快照携带较小的序号不会让“最近常听”的顺序回退
        playback_update_queue_meta(queue_payload(json!({"101": 3, "202": 9})))
            .expect("stale update");
        let queue = snapshot_queue();
        assert_eq!(queue["usageByAccount"]["101"].as_i64(), Some(11));

        // 队列删除时使用记录随外键级联清空，重建同名队列不会带出旧账号数据
        playback_remove_queue(json!({"queueId": "queue:playlist:1"}).to_string())
            .expect("remove queue");
        playback_replace_queue(queue_payload(json!({}))).expect("recreate queue");
        let queue = snapshot_queue();
        assert!(queue["usageByAccount"]
            .as_object()
            .expect("usage object")
            .is_empty());

        close();
        fs::remove_dir_all(root).expect("cleanup test directory");
    }

    #[test]
    fn history_keeps_distinct_catalog_versions_with_same_hash() {
        let _guard = test_db_lock();
        let root = temp_db_root("history-version-split");
        let database_path = root.join("storage.sqlite");
        initialize(database_path.to_string_lossy().into_owned()).expect("initialize storage");

        let hash = "ABCDEF0123456789ABCDEF0123456789";
        let song_a = json!({
            "id": format!("kugou:{hash}"),
            "mixSongId": 0,
            "song_id": "123",
            "title": "版本A",
            "hash": hash,
            "plugin_data": { "song_id": "999" },
        });
        let song_b = json!({
            "id": format!("other:{hash}"),
            "mixSongId": "0",
            "song_id": "456",
            "title": "版本B",
            "hash": hash,
        });
        for (song, played_at, listened) in [(song_a, 1_000, 1_000), (song_b, 2_000, 2_000)] {
            let record = json!({
                "accountId": "42", "song": song, "playedAt": played_at, "maxEntries": 1000,
            })
            .to_string();
            history_record_play(record).expect("record versioned play");
            let listen = json!({
                "accountId": "42", "song": song, "listenedMs": listened,
            })
            .to_string();
            history_add_listen_time(listen).expect("accumulate listen time");
        }

        let entries = history_entries_for("42");
        let list = entries.as_array().expect("entries array");
        assert_eq!(list.len(), 2, "不同 MixSongID 版本不得因同 hash 合并为一行");
        let mut by_version = std::collections::HashMap::new();
        for entry in list {
            let version = entry["song"]["song_id"]
                .as_str()
                .expect("song_id string preserved")
                .to_string();
            by_version.insert(version, entry["listenedMs"].as_i64().unwrap_or(0));
        }
        assert_eq!(by_version.get("123"), Some(&1_000));
        assert_eq!(by_version.get("456"), Some(&2_000));

        close();
        fs::remove_dir_all(root).expect("cleanup test directory");
    }

    #[test]
    fn history_converges_same_version_across_view_ids_and_keeps_uint64_exact() {
        let _guard = test_db_lock();
        let root = temp_db_root("history-version-converge");
        let database_path = root.join("storage.sqlite");
        initialize(database_path.to_string_lossy().into_owned()).expect("initialize storage");

        let big_version = "9007199254740993";
        for (id, played_at) in [
            ("cloud:abc".to_string(), 1_000),
            ("kugou:abc".to_string(), 2_000),
        ] {
            let song = json!({
                "id": id,
                "mixSongId": 0,
                "song_id": big_version,
                "title": "大版本号",
                "hash": "abcabcabcabcabcabcabcabcabcabcab",
            });
            let record = json!({
                "accountId": "42", "song": song, "playedAt": played_at, "maxEntries": 1000,
            })
            .to_string();
            history_record_play(record).expect("record same version");
        }

        let entries = history_entries_for("42");
        let list = entries.as_array().expect("entries array");
        assert_eq!(list.len(), 1, "同一版本不同 view id 应收敛到同一曲库版本行");
        assert_eq!(list[0]["playCount"].as_i64(), Some(2));
        assert_eq!(list[0]["lastPlayedAt"].as_i64(), Some(2_000));
        assert_eq!(
            list[0]["song"]["historyKey"].as_str(),
            Some("9007199254740993:2000"),
        );
        assert_eq!(
            list[0]["song"]["song_id"].as_str(),
            Some(big_version),
            "超过 2^53 的版本号字符串必须原样往返",
        );

        close();
        fs::remove_dir_all(root).expect("cleanup test directory");
    }

    #[test]
    fn private_plugin_source_song_key_never_collides_with_catalog_version() {
        let _guard = test_db_lock();
        // 纯函数口径：私有源（pluginSource 或 metadata.plugin_source）不进 mx:，数字 id 兜底对齐 TS。
        let catalog = json!({ "id": "555", "mixSongId": 555, "hash": "CAT555" });
        assert_eq!(super::normalize_song_key(&catalog), "mx:555");
        let private_song_id = json!({
            "id": "music-plugin:fm-1", "song_id": "555", "mixSongId": 0,
            "pluginSource": "music-plugin/fm-1", "hash": "PRIV-HASH",
        });
        assert_eq!(
            super::normalize_song_key(&private_song_id),
            "hash:priv-hash"
        );
        let private_meta = json!({
            "id": "321", "mixSongId": "555", "metadata": { "plugin_source": "music-plugin/fm" },
        });
        assert_eq!(super::normalize_song_key(&private_meta), "id:321");
        assert_eq!(
            super::normalize_song_key(&json!({ "mixSongId": "abc", "id": "321", "hash": "H" })),
            "mx:321",
            "非十进制 mixSongId 不落 mx:，按 TS songVersionId 回退十进制 id",
        );
        assert_eq!(
            super::normalize_song_key(
                &json!({ "mixSongId": "abc", "id": "kugou:abc", "hash": "ABCD" })
            ),
            "hash:abcd",
        );

        let root = temp_db_root("private-song-key-isolation");
        let database_path = root.join("storage.sqlite");
        initialize(database_path.to_string_lossy().into_owned()).expect("initialize storage");

        let private_play = json!({
            "accountId": "42", "song": private_song_id, "playedAt": 1_000, "maxEntries": 1000,
        })
        .to_string();
        history_record_play(private_play).expect("record private play");
        let catalog_song = json!({
            "id": "555", "mixSongId": 555, "song_id": "555", "hash": "CAT-HASH",
            "title": "曲库同号歌曲", "artist": "官方歌手", "duration": 180,
        });
        history_record_play(
            json!({ "accountId": "42", "song": catalog_song, "playedAt": 2_000, "maxEntries": 1000 })
                .to_string(),
        )
        .expect("record catalog play");

        let entries = history_entries_for("42");
        let list = entries.as_array().expect("entries array");
        assert_eq!(
            list.len(),
            2,
            "私有源与曲库同号曲目不得共用 play_history 行"
        );
        let private_row = list
            .iter()
            .find(|row| row["song"]["pluginSource"].as_str() == Some("music-plugin/fm-1"))
            .expect("私有源行保留 pluginSource");
        assert_eq!(private_row["playCount"].as_i64(), Some(1));

        // 队列同时含两首：重启读取（重新从 songs 表 hydrate）后各自保留 payload，不互相覆盖。
        playback_replace_queue(
            json!({
                "queue": { "id": "q:isolate", "title": "隔离测试", "songs": [private_song_id, catalog_song] },
                "activeQueueId": "q:isolate",
                "lastNonFmQueueId": "q:isolate",
            })
            .to_string(),
        )
        .expect("replace queue with both songs");
        let snapshot: Value =
            serde_json::from_str(&playback_get_snapshot(Some(true)).expect("read snapshot"))
                .expect("snapshot json");
        let queue = snapshot["queues"]
            .as_array()
            .expect("queues")
            .iter()
            .find(|item| item["id"].as_str() == Some("q:isolate"))
            .expect("queue q:isolate");
        let songs = queue["songs"].as_array().expect("queue songs");
        assert_eq!(songs.len(), 2);
        assert_eq!(
            songs[0]["pluginSource"].as_str(),
            Some("music-plugin/fm-1"),
            "私有源曲目队列恢复后仍保留 pluginSource 与自身 payload",
        );
        assert_ne!(
            songs[0]["title"], songs[1]["title"],
            "两首曲目的 payload_json 不得互相覆盖",
        );

        close();
        fs::remove_dir_all(root).expect("cleanup test directory");
    }

    #[test]
    fn history_find_group_keys_returns_only_matching_group_keys() {
        let _guard = test_db_lock();
        let root = temp_db_root("history-find-group-keys");
        let database_path = root.join("storage.sqlite");
        initialize(database_path.to_string_lossy().into_owned()).expect("initialize storage");

        // 曲库 123 行（history_key 前缀 123）与私有源 321 行（history_key 前缀恰为 321，但分组是 audio:priv321）。
        history_record_play(
            json!({
                "accountId": "42",
                "song": { "id": "123", "mixSongId": 123, "song_id": "123", "hash": "H123", "title": "曲库123" },
                "playedAt": 1_000, "maxEntries": 1000,
            })
            .to_string(),
        )
        .expect("record catalog 123");
        history_record_play(
            json!({
                "accountId": "42",
                "song": {
                    "id": "p:321", "song_id": "321", "hash": "PRIV321",
                    "pluginSource": "p/src", "title": "私有321",
                },
                "playedAt": 2_000, "maxEntries": 1000,
            })
            .to_string(),
        )
        .expect("record private 321");

        // 直接在 SQLite 内构造两行 song_key 非 mx:321 但 payload 含 song_id=321 的残留行，
        // 验证查询按分组键（payload 口径）而非 song_key 或 history_key 前缀匹配，同组残留行一次收齐。
        super::with_connection_mut(|connection| {
            let tx = connection.transaction().map_err(|e| super::err(format!("{e}")))?;
            for (song_key, history_key, played_at, hash) in [
                ("hash:legacy-321", "legacy-321:500", 500_i64, "H321-LEGACY"),
                ("id:legacy-321-b", "legacy-321-b:700", 700_i64, "H321-LEGACY-B"),
            ] {
                let legacy_payload = json!({
                    "id": format!("legacy-{played_at}"), "song_id": "321", "hash": hash, "title": "旧别名行",
                });
                tx.execute(
                    "INSERT OR REPLACE INTO songs (song_key, source_id, hash, title, artist, album, cover_url, duration, payload_json, updated_at) VALUES (?1, NULL, ?2, '旧别名行', '', '', '', 0, ?3, 500)",
                    rusqlite::params![song_key, hash, legacy_payload.to_string()],
                )
                .map_err(|e| super::err(format!("{e}")))?;
                tx.execute(
                    "INSERT OR REPLACE INTO play_history (account_id, song_key, history_key, last_played_at, play_count) VALUES ('42', ?1, ?2, ?3, 3)",
                    rusqlite::params![song_key, history_key, played_at],
                )
                .map_err(|e| super::err(format!("{e}")))?;
            }
            tx.commit().map_err(|e| super::err(format!("{e}")))?;
            Ok(())
        })
        .expect("insert legacy alias rows");

        let result: Value = serde_json::from_str(
            &super::history_find_group_keys(
                json!({ "accountId": "42", "groups": ["catalog:321"] }).to_string(),
            )
            .expect("find group keys"),
        )
        .expect("parse result");
        let items = result.as_array().expect("result array");
        let mut keys: Vec<&str> = items
            .iter()
            .map(|item| item["historyKey"].as_str().unwrap_or(""))
            .collect();
        keys.sort();
        assert_eq!(
            keys,
            vec!["legacy-321-b:700", "legacy-321:500"],
            "只返回 catalog:321 分组的 historyKey（含旧 song_key 残留行），不混入前缀同为 321 的私有源",
        );
        assert!(items.iter().all(|item| item["group"] == "catalog:321"));
        assert!(items.iter().all(|item| item.get("song").is_none()));

        close();
        fs::remove_dir_all(root).expect("cleanup test directory");
    }

    #[test]
    fn shared_song_identity_fixture_matches_rust_identity_helpers() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../tests/fixtures/song-identity-cases.json"
        ))
        .expect("解析共享歌曲身份夹具");
        let default_fallback = fixture
            .get("fallbackGroupId")
            .and_then(Value::as_str)
            .expect("夹具缺少 fallbackGroupId");
        let cases = fixture
            .get("cases")
            .and_then(Value::as_array)
            .expect("夹具缺少 cases 数组");
        assert!(!cases.is_empty(), "共享歌曲身份夹具不应为空");

        for case in cases {
            let name = case
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("<未命名用例>");
            let song = case.get("song").expect("用例缺少 song");
            let map = song.as_object().expect("用例 song 不是对象");
            // 显式空字符串 fallbackGroupId 必须覆盖默认值，因此区分字段缺省与空串。
            let fallback = case
                .get("fallbackGroupId")
                .and_then(Value::as_str)
                .unwrap_or(default_fallback);
            let expected_version = case
                .get("songVersionId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let expected_catalog = case
                .get("catalogCompletionId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let expected_group = case
                .get("historyGroupKey")
                .and_then(Value::as_str)
                .unwrap_or("");

            assert_eq!(
                super::song_version_key_id(map).unwrap_or_default(),
                expected_version,
                "songVersionId 不一致: {name}"
            );
            assert_eq!(
                super::catalog_completion_key_id(map).unwrap_or_default(),
                expected_catalog,
                "catalogCompletionId 不一致: {name}"
            );
            assert_eq!(
                super::history_group_key(song, fallback),
                expected_group,
                "historyGroupKey 不一致: {name}"
            );
        }
    }

    #[test]
    fn private_source_song_key_never_collides_with_catalog_version() {
        let catalog_song =
            json!({ "id": "555", "mixSongId": "555", "song_id": "555", "name": "曲库歌曲" });
        let catalog_key = super::normalize_song_key(&catalog_song);
        assert_eq!(catalog_key, "mx:555");

        let private_songs = [
            (
                "pluginSource",
                json!({
                    "id": "555", "mixSongId": "555", "song_id": "555",
                    "name": "私有源歌曲", "pluginSource": "music-plugin/fm",
                }),
            ),
            (
                "metadata.plugin_source",
                json!({
                    "id": "555", "mixSongId": "555", "song_id": "555",
                    "name": "私有源歌曲", "metadata": { "plugin_source": "  music-plugin/fm  " },
                }),
            ),
        ];
        for (source, song) in private_songs {
            let private_key = super::normalize_song_key(&song);
            assert_ne!(
                private_key, catalog_key,
                "私有源({source})与曲库同号歌曲不应共享主键"
            );
            assert!(
                !private_key.starts_with("mx:"),
                "私有源({source})主键不应进入 mx: 命名空间: {private_key}"
            );
        }
    }

    #[test]
    fn blank_local_path_does_not_produce_path_song_key() {
        let key = super::normalize_song_key(&json!({ "id": "local-1", "local_path": "   " }));
        assert!(
            !key.starts_with("path:"),
            "纯空白 local_path 不应生成 path: 主键: {key}"
        );
        assert_eq!(key, "id:local-1");
    }

    #[test]
    fn positive_decimal_value_enforces_decimal_number_contract() {
        let rejected = [
            json!(1e21),
            json!(1.5),
            json!(true),
            json!("0"),
            json!("000"),
            json!("1e5"),
            json!("-1"),
            json!("   "),
        ];
        for value in &rejected {
            assert_eq!(
                super::positive_decimal_value(Some(value)),
                None,
                "应拒绝非正十进制值: {value}"
            );
        }

        assert_eq!(
            super::positive_decimal_value(Some(&json!(" 0042 "))),
            Some("42".to_string())
        );
        assert_eq!(
            super::positive_decimal_value(Some(&json!(42))),
            Some("42".to_string())
        );
        assert_eq!(
            super::positive_decimal_value(Some(&json!(42.0))),
            Some("42".to_string())
        );
        assert_eq!(super::positive_decimal_value(None), None);
    }
}
