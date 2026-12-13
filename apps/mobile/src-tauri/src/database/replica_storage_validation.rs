// 仅用于隔离 eval。原生请求复用生产协议处理器，避免用测试进程的逐行 JSON 传输大块。
use super::*;
use http_body_util::{BodyExt, Full, Limited};
use hyper::{body::Incoming, service::service_fn, Request, Response};
use std::convert::Infallible;

async fn handle(request: Request<Incoming>) -> Result<Response<Full<bytes::Bytes>>, Infallible> {
    let (head, body) = request.into_parts();
    let Ok(Ok(data)) = tokio::time::timeout(
        std::time::Duration::from_secs(30),
        Limited::new(body, PART).collect(),
    )
    .await
    else {
        return Ok(Response::builder()
            .status(413)
            .body(Full::new(bytes::Bytes::new()))
            .unwrap());
    };
    let request = Request::from_parts(head, data.to_bytes().to_vec());
    Ok(respond("main", request).map(|bytes| Full::new(bytes.into())))
}

pub(crate) fn serve() -> Result<u16, String> {
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).map_err(io)?;
    let port = listener.local_addr().map_err(io)?.port();
    listener.set_nonblocking(true).map_err(io)?;
    std::thread::spawn(move || {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async move {
                let listener = tokio::net::TcpListener::from_std(listener).unwrap();
                while let Ok((socket, _)) = listener.accept().await {
                    tokio::spawn(async move {
                        let _ = socket.set_nodelay(true);
                        // 限制单次请求，不能按 TCP 连接寿命截断正在验证的长流。
                        let _ = hyper::server::conn::http1::Builder::new()
                            .timer(hyper_util::rt::TokioTimer::new())
                            .header_read_timeout(std::time::Duration::from_secs(30))
                            .serve_connection(
                                hyper_util::rt::TokioIo::new(socket),
                                service_fn(handle),
                            )
                            .await;
                    });
                }
            })
    });
    Ok(port)
}

fn scope() -> CaptureScope {
    serde_json::from_value(json!({"database":"library","configuration":{"sourceId":"source","epoch":"epoch","actor":"actor","generation":Uuid::new_v4().to_string(),"profileHash":"a".repeat(64),"tables":["todo_item"]}})).unwrap()
}
// 并行用例各用独立的窗口身份，模拟窗口销毁时不能释放其他用例的租约。
fn open(root: &Path, scope: &CaptureScope, task: &str) -> Result<String, String> {
    let reply = session(
        root,
        &scope.configuration.generation,
        Session::Open {
            scope: scope.clone(),
            task: task.into(),
            protocol: 1,
        },
    )?;
    Ok(reply["token"].as_str().unwrap().to_string())
}
fn create(owner: &str, token: &str, purpose: Purpose) -> String {
    String::from_utf8(execute(owner, token, Operation::Create { purpose }, &[]).unwrap()).unwrap()
}
fn close(root: &Path, scope: &CaptureScope, task: &str) {
    session(
        root,
        &scope.configuration.generation,
        Session::Close {
            scope: scope.clone(),
            task: task.into(),
        },
    )
    .unwrap();
}
#[test]
fn temporary_files_reject_partial_corrupt_and_stale_inputs_and_keep_only_verified_pages() {
    let scope = scope();
    let owner = &scope.configuration.generation;
    let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
    let task = Uuid::new_v4().to_string();
    let token = open(&root, &scope, &task).unwrap();
    let next = Uuid::new_v4().to_string();
    assert!(open(&root, &scope, &next).unwrap_err().contains("BUSY"));
    let material = b"frozen bytes";
    let hash = format!("{:x}", Sha256::digest(material));
    let size = material.len() as u64;
    let id = create(owner, &token, Purpose::Changes);
    let write = |offset| Operation::Write {
        id: id.clone(),
        offset,
    };
    let seal = || Operation::Seal {
        slot: None,
        id: id.clone(),
        size,
        hash: hash.clone(),
    };
    let read = || Operation::Read {
        id: id.clone(),
        offset: 0,
        length: size as usize,
    };
    execute(owner, &token, write(0), &material[..2]).unwrap();
    assert_eq!(execute(owner, &token, seal(), &[]).unwrap_err(), DAMAGED);
    assert_eq!(execute(owner, &token, read(), &[]).unwrap_err(), INVALID);
    assert_eq!(
        execute(owner, &token, write(1), material).unwrap_err(),
        INVALID
    );
    execute(owner, &token, write(2), &material[2..]).unwrap();
    let path = root.join("work").join(&task).join(&id);
    fs::write(&path, b"broken bytes").unwrap();
    assert_eq!(execute(owner, &token, seal(), &[]).unwrap_err(), DAMAGED);
    fs::write(&path, material).unwrap();
    execute(owner, &token, seal(), &[]).unwrap();
    assert_eq!(execute(owner, &token, read(), &[]).unwrap(), material);
    assert_eq!(execute("other", &token, read(), &[]).unwrap_err(), CLOSED);
    assert_eq!(
        execute(owner, &token, write(size), b"x").unwrap_err(),
        INVALID
    );
    fs::write(&path, b"x").unwrap();
    assert_eq!(execute(owner, &token, read(), &[]).unwrap_err(), DAMAGED);
    let plan = create(owner, &token, Purpose::Plan);
    assert_eq!(
        execute(
            owner,
            &token,
            Operation::Truncate {
                id: plan,
                size: LIMIT + 1
            },
            &[]
        )
        .unwrap_err(),
        FULL
    );
    let page = create(owner, &token, Purpose::Page);
    execute(
        owner,
        &token,
        Operation::Write {
            id: page.clone(),
            offset: 0,
        },
        material,
    )
    .unwrap();
    execute(
        owner,
        &token,
        Operation::Seal {
            slot: None,
            id: page,
            size,
            hash: hash.clone(),
        },
        &[],
    )
    .unwrap();
    let lookup = || Operation::Page {
        rollup: false,
        hash: hash.clone(),
        limit: size,
    };
    close(&root, &scope, &task);
    assert!(!path.exists());
    let destroyed = std::time::Instant::now();
    fs::remove_dir_all(root.join("work")).unwrap();
    let current = open(&root, &scope, &next).unwrap();
    release_window(owner, destroyed);
    close(&root, &scope, &task);
    assert_eq!(execute(owner, &token, read(), &[]).unwrap_err(), CLOSED);
    let found = String::from_utf8(execute(owner, &current, lookup(), &[]).unwrap()).unwrap();
    let (page, _) = found.split_once('/').unwrap();
    assert_eq!(
        execute(
            owner,
            &current,
            Operation::Read {
                id: page.into(),
                offset: 0,
                length: size as usize
            },
            &[]
        )
        .unwrap(),
        material
    );
    fs::remove_dir_all(root.join("pages")).unwrap();
    assert!(execute(owner, &current, lookup(), &[]).unwrap().is_empty());
    close(&root, &scope, &next);
    assert_eq!(fs::read_dir(root.join("work")).unwrap().count(), 0);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn join_delta_rejects_a_different_plan_or_a_mutated_original_before_export() {
    let scope = scope();
    let owner = &scope.configuration.generation;
    let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
    let task = Uuid::new_v4().to_string();
    let token = open(&root, &scope, &task).unwrap();
    let plan = create(owner, &token, Purpose::Plan);
    let other = create(owner, &token, Purpose::Plan);
    let before = create(owner, &token, Purpose::Plan);
    let id = create(owner, &token, Purpose::Changes);
    let source = root.join("source.db");
    let sql = rusqlite::Connection::open(&source).unwrap();
    sql.execute_batch("CREATE TABLE todo_item(id INTEGER PRIMARY KEY, value BLOB)")
        .unwrap();
    let write = || Operation::Write {
        id: plan.clone(),
        offset: 0,
    };
    execute(owner, &token, write(), &fs::read(&source).unwrap()).unwrap();
    execute(
        owner,
        &token,
        Operation::Baseline {
            id: before.clone(),
            plan: plan.clone(),
        },
        &[],
    )
    .unwrap();
    sql.execute_batch("INSERT INTO todo_item VALUES(9007199254740993,x'ff00')")
        .unwrap();
    execute(owner, &token, write(), &fs::read(&source).unwrap()).unwrap();
    let export = |name: &str, output: &str| {
        execute(
            owner,
            &token,
            Operation::JoinDelta {
                id: output.into(),
                before: before.clone(),
                plan: name.into(),
            },
            br#"["todo_item"]"#,
        )
    };
    assert_eq!(export(&other, &id).unwrap_err(), INVALID);
    let sealed = String::from_utf8(export(&plan, &id).unwrap()).unwrap();
    let (size, hash) = sealed.split_once('/').unwrap();
    let data = execute(
        owner,
        &token,
        Operation::Read {
            id,
            offset: 0,
            length: size.parse().unwrap(),
        },
        &[],
    )
    .unwrap();
    assert_eq!(format!("{:x}", Sha256::digest(&data)), hash);
    let mut stream = std::io::Cursor::new(data);
    let input: &mut dyn Read = &mut stream;
    let mut changes = rusqlite::session::ChangesetIter::start_strm(&input).unwrap();
    use rusqlite::fallible_streaming_iterator::FallibleStreamingIterator;
    let row = changes.next().unwrap().unwrap();
    assert_eq!(
        row.new_value(0).unwrap().as_i64().unwrap(),
        9007199254740993
    );
    assert_eq!(row.new_value(1).unwrap().as_blob().unwrap(), &[255, 0]);
    assert!(changes.next().unwrap().is_none());
    let path = root.join("work").join(&task).join(&before);
    let mut bytes = fs::read(&path).unwrap();
    bytes[42] ^= 1;
    fs::write(&path, bytes).unwrap();
    let invalid = create(owner, &token, Purpose::Changes);
    assert_eq!(export(&plan, &invalid).unwrap_err(), DAMAGED);
    assert_eq!(
        execute(
            owner,
            &token,
            Operation::Read {
                id: invalid,
                offset: 0,
                length: 1
            },
            &[]
        )
        .unwrap_err(),
        INVALID
    );
    close(&root, &scope, &task);
    drop(sql);
    fs::remove_dir_all(root).unwrap();
}
