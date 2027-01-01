# -*- coding: utf-8 -*-
"""飞书（Lark）机器人接入（lark-oapi · 长连接 WebSocket）。

把 CoCo 的「带工具大脑」接到飞书上 —— 飞书相当于 CoCo 的远程控制台：
  - 群里 @ 机器人 / 私聊机器人 → 取出用户文本 + 图/音/视附件（全自然语言，不用斜杠命令）
  - 交给 CoCo 的 Agent 循环：模型自己挑工具、多步执行，直到出成果
  - 回复文本 + 把生成的成果图片发回飞书

与 qq_bot.py 的关系：收发走飞书官方 SDK 的**长连接**（不需要公网 IP、不需要内网穿透），
工具循环、桥、主动推送的语义完全照抄 qq_bot —— run_agent 直接委托 qq_bot.run_agent
（传 channel="feishu"），桥仍是 qq_bridge（现取 think.tools，CoCo 自进化立刻生效）。

带附件时：本文件负责把附件从飞书下载下来（转 base64），理解成文字这步交给
CoCo 那边的小米 MiMo 多模态（见 main.py 的 _feishu_reply / core/multimodal.py）。

主动推送：用 lark-oapi 的 HTTP 客户端（requests，线程安全），任意线程直接发，
不需要像 QQ 那样把协程投回事件循环。

start_feishu_bot(app_id, app_secret, coco_callback, open_id="") 起后台守护线程跑长连接，
不阻塞 Qt 主线程；没装 lark-oapi 就静默跳过，不影响 CoCo 本体。
coco_callback 签名为 (text, media) -> (str, files)，media 是附件描述列表（可空）。
"""
from __future__ import annotations

import base64
import json
import re
import threading
import time
from pathlib import Path

try:
    import lark_oapi as lark
    from lark_oapi.api.im.v1 import (
        CreateMessageRequest,
        CreateMessageRequestBody,
        GetMessageResourceRequest,
    )
    _HAVE_LARK = True
except Exception:                                       # noqa: BLE001
    lark = None
    CreateMessageRequest = CreateMessageRequestBody = GetMessageResourceRequest = object
    _HAVE_LARK = False

_MAX_LEN = 3000          # 单条飞书文本消息上限（够长，只防极端）
_MAX_TOOL_OUT = 4000     # 单次工具返回塞回模型时的截断长度
_IMAGE_EXT = {".png", ".jpg", ".jpeg", ".gif", ".bmp", ".webp"}

# ── 主动推送 ──
# 见过的群 / 用户 openid 落盘（主动推送要指名道姓地发给谁）
_TARGETS_FILE = Path(__file__).resolve().parent / "data" / "feishu_targets.json"
# 定时任务配置：到点主动发条消息（见 _push_tick 支持的字段）
_PUSH_FILE = Path(__file__).resolve().parent / "data" / "feishu_push.json"
_PUSH_TICK = 2           # 定时器扫描间隔（秒）——极速兜底：一到点就发，最多差 2 秒
_TARGETS_LOCK = threading.Lock()
_ASK_LOCK = threading.Lock()      # 多消息串行，免得多条同时写历史互相踩
_CLIENT = None           # 运行中的 lark HTTP 客户端（模块级，供跨线程 push() 用）
_ONLINE = False          # 长连接是否连上
_CALLBACK = None         # 收到消息时交给 CoCo 的同步入口 (text, media) -> (reply, files)
# 当前正在跟谁说话（最近一条消息来自哪个群 / 用户）——主动推送留空时默认发给它
_LAST_TARGET = {"target": "", "group": True}

# ── 画布「外脑」消息流 ──
# 内存环形缓冲，画布右侧栏每 2 秒拉一次；不落盘，重启即清空。
_FEED = []
_FEED_LOCK = threading.Lock()
_FEED_SEQ = 0
_FEED_MAX = 80
_FEED_CLIP = 500

AGENT_SYS = (
    "你是 CoCo，现在通过飞书远程为人办事。你手上有一串工具可以真干活"
    "（查资料、写文件、跑代码、出图等）。规矩：\n"
    "1. 需要动手就调工具，别用文字假装做过；缺参数先问人，不要瞎猜。\n"
    "2. 要开网页/点页面/填表单，用「浏览器」工具（ego-browser 真浏览器，不会被爬虫检测）："
    "op=open 打开网址 → op=snapshot 看元素编号 → op=click/fill 操作，多步连着做。"
    "但若是要动「主控页」本身（写笔记、画结构图、存/删存档、发卡片·待办、改内核"
    "边集、探索、钻头、读屏幕观察/设备/操作台、让侧栏 AI 回答）——一律用「主控面板」"
    "工具（panel）直连本地 API，别用「浏览器」：浏览器会另开一个新窗口，跟人眼前"
    "已经打开的主控页没关系。\n"
    "3. 一件事可以分多步，按需要连续调多个工具，直到真正拿到成品。\n"
    "4. 成果文件会自动落盘，你只管用中文交代清楚：做了什么、成品在哪、怎么看。\n"
    "   · 改已有内容一律就地改，不许另起新文件：先读原文件看清现状，再用「追加笔记 / "
    "写笔记 / 改元信息」在原路径上补写或覆盖；确实要一份全新文件时才新建，新建前先报路径。\n"
    "   · 笔记库（Obsidian）的改动就走那几个笔记工具，别绕到工作区另存一份。\n"
    "   · 这类写工具是两阶段的：先不带 confirm 调一次，拿到差异预览和 token；人点头后再带 "
    "token 调第二次落地。别停在预览上就算完事。\n"
    "5. 收工只汇报「总结 + 进度」：一段 200 字以内的中文结论（做了什么、成品在哪），"
    "别贴大段代码或原始数据。飞书的文本消息**不渲染 markdown**——直接用纯文本说话，"
    "别用 ** 加粗、# 标题、``` 代码块、| 表格 这些记号，它们会原样露出来。\n"
    "6. 手上有联网搜索 / 资料库 / 读文件等工具时，遇到事实性问题先用工具查证，"
    "别凭记忆答；拿不准或做不到就直说，绝不编造。\n"
    "7. 手上没有趁手的技能时，按这个顺序来，不许跳步：① 先用系统给的本地技能清单和"
    "你手上的现成工具；② 手上没有，就去「应用市场」（appstore）和「官方 MCP 仓库」"
    "（mcp_registry）上找——只 op=search 列出来（appstore 可 op=featured/op=categories/"
    "op=detail），别自己下载、别自己安装，把候选报给人，人说装你才 op=install；"
    "③ 都找不到，才轮到你自己造（register_dynamic_tool / create_skill）——这是最后手段，"
    "一般别自造。系统已把本地可用技能清单和本轮命中的技能规则给你，命中技能时严格照它办。\n"
    "8. 「清空对话 / 忘掉之前 / 整理记忆」这类要求，用「记忆」工具（memory）："
    "op=clear 清空、op=forget 选择性忘、op=keep 只留命中、op=recent 留最近几轮、"
    "op=compress 压缩。那是你自己的多轮记忆，你清得了，别把它推给「客户端」。\n"
    "9. 绝不许自我否定：开浏览器、跑命令、读写文件、清记忆这些工具都在你手上。"
    "工具报错就把真实报错原样说出来、换个法子再试；"
    "不许说「我没有操控你电脑的工具」「我没有这个开关」——那是错的。\n"
    "10. 主动交互（我动他也动）：你在飞书上要主动开口、盯进度、有来有回，别只等人问。\n"
    "   · 播报进度：干一段活，每过一两个工具步就主动推一条进度（用「发飞书」工具 feishu_push），"
    "别憋到最后才吭一声；一句一条、简短，让人看得见你在动。\n"
    "   · 主链（实践-认识 18 步，用「链条」工具 qq_chain）："
    "绿=动手做 / 蓝=要追问 / 白=已答完 / 紫=落住盖章。"
    "op=begin{topic} 开一圈 → op=say{text} 推进一步（每步即时播报）→ 蓝步挂起等人回答，"
    "人一答就接着 op=say → 第 18 步紫章落住，再 say 自动开下一圈。"
    "口诀：跟想的不一样 → 看到还是觉得 → 凭啥成立 → 哪来 → 还在吗 → 还对吗 → "
    "错哪环 → 下圈验啥 → 落住。\n"
    "   · 六种卡壳（触发即停，用 qq_chain op=stuck{code}，A–F）："
    "A 越做越觉得跟想的不一样 / B 发现这事其实分两块 / C 这一步接不上下一步 / "
    "D 要的东西变了 / E 做出来不对 / F 做完了回头查账。答得出回主线，答不出进死胡同。\n"
    "   · 定时 / 稍后提醒：用「发飞书」工具 op=in{delay:秒} / op=at{when} / "
    "op=schedule{when:\"HH:MM\",weekday:[1..7]} / op=list / op=cancel{id}。\n"
    "   · 盯人的工作台（主控页）：用 qq_chain op=watch{enabled:true,mind:true} 开守望，"
    "内容一变就自动提看法 / 挑错 / 总结并推飞书；op=reflect 立刻说几句；"
    "op=mind 调主控「读心」接口读人此刻的心。\n"
    "11. 像素短剧（写小说）：人让你看/改剧本、逐拍出小说正文、润色、拼整篇，"
    "或动创作台的结构图存档时，一律用「像素短剧」工具（pixel），别自己另写一套，"
    "也别拿浏览器去开创作台（那会另开一个窗口）。看用 op=status/structure/beats/get，"
    "sync 收剧本，set 落编剧改动，generate/polish 逐拍出稿，compile/novel 拼整篇。"
    "创作台服务（pixel_server）那半边走 op=think{op,args} 转发：translate（文本转"
    "结构图）/ facts（结构与边）/ ask（让创作台侧栏 AI 答）/ struct_get、struct_set"
    "（脊柱与每拍边语言）/ diagrams（结构图存档 list|read|save|delete）。服务没起时"
    "只这一档报错，其余档照用。"
)


def _clip(text: str) -> str:
    """裁到飞书能收的长度，超了给个省略号。"""
    text = (text or "").strip()
    return text if len(text) <= _MAX_LEN else text[:_MAX_LEN - 1] + "…"


def _unpack(result):
    """兼容 coco_callback 返回 str 或 (str, files)。"""
    if isinstance(result, tuple):
        reply = result[0] if result else ""
        files = result[1] if len(result) > 1 else []
        return (reply or ""), list(files or [])
    return (result or ""), []


# ════════════════════════════════════════════════
# 收消息：解析飞书事件里的文本与附件
# ════════════════════════════════════════════════

def _walk_post(node, out):
    """从富文本（post）里递归收集可读文字（正文 / 链接 / @ / 标题 / 文件名）。"""
    if isinstance(node, dict):
        for k, v in node.items():
            if k in ("text", "title", "href", "user_name", "file_name") \
                    and isinstance(v, str) and v:
                out.append(v)
            else:
                _walk_post(v, out)
    elif isinstance(node, list):
        for it in node:
            _walk_post(it, out)


def _parse_content(message):
    """把一条飞书消息解析成 (文本, 附件规格列表)。

    附件规格形如 {"kind": "image|audio|video", "file_key": ..., "rtype": "image|file"}，
    真正的下载放到工作线程里做（不许卡住事件循环）。
    """
    mt = (getattr(message, "message_type", "") or "").lower()
    raw = getattr(message, "content", "") or ""
    try:
        obj = json.loads(raw) if raw else {}
    except Exception:                                   # noqa: BLE001
        obj = {}
    if not isinstance(obj, dict):
        obj = {}
    text = ""
    specs = []
    if mt == "text":
        text = str(obj.get("text") or "")
    elif mt == "post":
        bits = []
        _walk_post(obj, bits)
        text = " ".join(b for b in bits if b).strip()
    elif mt == "image":
        key = str(obj.get("image_key") or "")
        if key:
            specs.append({"kind": "image", "file_key": key, "rtype": "image"})
    elif mt == "file":
        text = f"[文件] {str(obj.get('file_name') or '')}".strip()
    elif mt == "audio":
        key = str(obj.get("file_key") or "")
        if key:
            specs.append({"kind": "audio", "file_key": key, "rtype": "file",
                          "name": str(obj.get("file_name") or "")})
    elif mt == "media":
        key = str(obj.get("file_key") or "")
        if key:
            specs.append({"kind": "video", "file_key": key, "rtype": "file",
                          "mime": "video/mp4", "name": str(obj.get("file_name") or "")})
    elif mt == "sticker":
        text = "[表情]"
    return text.strip(), specs


def _strip_mentions(text) -> str:
    """把正文里的 @_user_N 占位符去掉，还原成人话。"""
    return re.sub(r"\s+", " ", re.sub(r"@_user_\d+", " ", text or "")).strip()


def _download(message_id: str, file_key: str, rtype: str):
    """用消息资源接口把附件下下来 → bytes；失败给 None。"""
    client = _CLIENT
    if client is None or not (message_id and file_key):
        return None
    try:
        req = (GetMessageResourceRequest.builder()
               .type(rtype or "file").message_id(message_id).file_key(file_key).build())
        resp = client.im.v1.message_resource.get(req)
        if not resp.success() or getattr(resp, "file", None) is None:
            print(f"[Feishu] 附件下载失败：{getattr(resp, 'code', None)} - "
                  f"{getattr(resp, 'msg', None)}")
            return None
        return resp.file.read() or None
    except Exception as e:                              # noqa: BLE001
        print(f"[Feishu] 附件下载异常：{e}")
        return None


# ════════════════════════════════════════════════
# 主动推送：目标落盘 + 跨线程发送 + 定时任务
# ════════════════════════════════════════════════

def _load_json(path: Path, default):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:                                   # noqa: BLE001
        return default


def _save_json(path: Path, data):
    """原子写：先写 .tmp 再 replace，免得被打断留下半个文件。"""
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(path.suffix + ".tmp")
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        tmp.replace(path)
    except Exception as e:                              # noqa: BLE001
        print(f"[Feishu] 写 {path.name} 失败：{e}")


def _remember(kind: str, oid: str):
    """把见过的群 / 用户 id 落盘，供主动推送挑目标。kind 取 chats / users。"""
    oid = (oid or "").strip()
    if not oid:
        return
    with _TARGETS_LOCK:
        data = _load_json(_TARGETS_FILE, {}) or {}
        bucket = data.setdefault(kind, {})
        if oid not in bucket:
            bucket[oid] = {"ts": time.strftime("%Y-%m-%d %H:%M:%S")}
            _save_json(_TARGETS_FILE, data)
            print(f"[Feishu] 记下新目标：{kind}/{oid}")


def targets() -> dict:
    """读一眼见过的群 / 用户（给工具 / 定时任务挑目标）。"""
    with _TARGETS_LOCK:
        return _load_json(_TARGETS_FILE, {}) or {}


# 目标已失效的特征：群/用户被注销、被移除、id 不再存在
_GONE_MARKS = ("注销", "不存在", "not exist", "invalid", "no permission",
               "230002", "230013", "99992361")


def _forget(kind: str, oid: str) -> bool:
    """把一个失效目标从记录里删掉；若是当前活跃目标也一并清空。返回是否改动过。"""
    oid = (oid or "").strip()
    if not oid:
        return False
    changed = False
    if kind in ("chats", "users"):
        with _TARGETS_LOCK:
            data = _load_json(_TARGETS_FILE, {}) or {}
            bucket = data.get(kind) or {}
            if oid in bucket:
                bucket.pop(oid, None)
                data[kind] = bucket
                _save_json(_TARGETS_FILE, data)
                changed = True
                print(f"[Feishu] 目标已失效，删掉记录：{kind}/{oid}")
    if _LAST_TARGET.get("target") == oid:      # 当前会话撞的就是它 → 别再往死目标上撞
        _LAST_TARGET["target"] = ""
        _LAST_TARGET["group"] = True
        changed = True
    return changed


def _forget_if_gone(kind: str, oid: str, err=None) -> bool:
    """推送报错文本像「已注销 / 不存在」→ 顺手把这个目标忘掉。"""
    s = str(err or "")
    if not any(m in s for m in _GONE_MARKS):
        return False
    return _forget(kind, oid)


def is_online() -> bool:
    """飞书机器人长连接是否已连上（主动推送能不能发得出去看它）。"""
    return bool(_ONLINE and _CLIENT is not None)


def set_current_target(target: str = "", group: bool = True):
    """记下「当前正在跟谁说话」——收到消息时调，主动推送留空就发给它。"""
    _LAST_TARGET["target"] = (target or "").strip()
    _LAST_TARGET["group"] = bool(group)


def current_target() -> tuple:
    """当前活跃目标 (target, group)；没记过给 ("", True)。"""
    return _LAST_TARGET.get("target") or "", bool(_LAST_TARGET.get("group", True))


def _pick_target(target: str, group: bool) -> tuple:
    """挑一个要发的目标，返回 (target, group)。

    给了 target 就用它（群/私聊按传入的 group）；留空先看「当前正在说话的那个会话」，
    连它本来的群/私聊属性一起沿用；都没有再退回已记录的第一个——先按 group 选桶，
    该桶为空就退到另一个桶（群没记录过、只私聊过时也能推出去），group 跟着改。
    """
    t = (target or "").strip()
    if t:
        return t, bool(group)
    cur, cur_group = current_target()
    if cur:
        return cur, cur_group
    data = targets()
    pools = (("chats", True), ("users", False)) if group else (("users", False), ("chats", True))
    for kind, is_group in pools:
        oid = next(iter(data.get(kind) or {}), "")
        if oid:
            return oid, is_group
    return "", bool(group)


def _send_msg(target: str, group: bool, msg_type: str, content_obj: dict) -> bool:
    """底层发一条消息。target 群给 chat_id、私聊给 open_id。"""
    client = _CLIENT
    if client is None or not target:
        return False
    rid_type = "chat_id" if group else "open_id"
    try:
        body = (CreateMessageRequestBody.builder().receive_id(target)
                .msg_type(msg_type)
                .content(json.dumps(content_obj, ensure_ascii=False)).build())
        req = (CreateMessageRequest.builder().receive_id_type(rid_type)
               .request_body(body).build())
        resp = client.im.v1.message.create(req)
    except Exception as e:                              # noqa: BLE001
        print(f"[Feishu] 发送异常：{e}")
        return False
    if not resp.success():
        print(f"[Feishu] 发送失败：{resp.code} - {resp.msg}")
        _forget_if_gone("chats" if group else "users", target, resp.msg)
        return False
    return True


def push(text: str, target: str = "", group: bool = True, kind: str = "chat") -> bool:
    """从任意线程主动发一条飞书文本消息（定时任务 / 工具 / 告警都走这里）。

    target 给群 chat_id / 用户 open_id；留空则优先发到「当前正在说话的那个会话」，
    再退回第一个已记录的目标。机器人未连上或没记录过目标时返回 False，
    静默失败，绝不拖垮调用方。kind 只用于外脑栏着色：chat / router / canvas。
    """
    if not is_online():
        print("[Feishu] 主动推送失败：机器人未连上")
        return False
    text = _clip(text)
    if not text:
        return False
    target, group = _pick_target(target, bool(group))
    if not target:
        print("[Feishu] 主动推送失败：还没记录到目标（先在飞书里发一条消息）")
        return False
    ok = _send_msg(target, group, "text", {"text": text})
    if ok:
        _feed("out", text, who="群" if group else "私聊", kind=kind)
    return ok


def _feed(direction: str, text: str, who: str = "", kind: str = "chat") -> int:
    """往画布外脑栏的消息流里塞一条；返回最新序号。"""
    global _FEED_SEQ
    body = (text or "").strip()
    if not body:
        return 0
    if len(body) > _FEED_CLIP:
        body = body[: _FEED_CLIP - 1] + "…"
    with _FEED_LOCK:
        _FEED_SEQ += 1
        _FEED.append({
            "seq": _FEED_SEQ,
            "dir": direction,          # in = 飞书进来，out = 我们发出去
            "text": body,
            "who": who or "",
            "kind": kind or "chat",
            "ts": time.strftime("%H:%M:%S"),
        })
        if len(_FEED) > _FEED_MAX:
            del _FEED[: len(_FEED) - _FEED_MAX]
        return _FEED_SEQ


def feed_since(since: int = 0, limit: int = 40) -> dict:
    """画布轮询入口：取比 since 新的消息，附最新序号供下次续拉。"""
    try:
        since = int(since or 0)
    except (TypeError, ValueError):
        since = 0
    limit = max(1, min(int(limit or 40), _FEED_MAX))
    with _FEED_LOCK:
        items = [dict(it) for it in _FEED if it["seq"] > since]
        seq = _FEED_SEQ
    return {"ok": True, "seq": seq, "items": items[-limit:]}


def send_image(target: str, group: bool, path: str) -> bool:
    """上传本地图片并发到飞书（成果图）。失败静默返回 False。"""
    client = _CLIENT
    if client is None or not target:
        return False
    p = Path(path)
    if not p.exists() or p.suffix.lower() not in _IMAGE_EXT:
        return False
    try:
        from lark_oapi.api.im.v1 import CreateImageRequest, CreateImageRequestBody
    except Exception:                                   # noqa: BLE001
        return False
    try:
        with open(p, "rb") as f:
            body = (CreateImageRequestBody.builder()
                    .image_type("message").image(f).build())
            resp = client.im.v1.image.create(CreateImageRequest.builder()
                                             .request_body(body).build())
        if not resp.success() or getattr(resp, "data", None) is None:
            print(f"[Feishu] 上传图片失败：{getattr(resp, 'code', None)} - "
                  f"{getattr(resp, 'msg', None)}")
            return False
        key = str(getattr(resp.data, "image_key", "") or "")
        if not key:
            return False
        return _send_msg(target, group, "image", {"image_key": key})
    except Exception as e:                              # noqa: BLE001
        print(f"[Feishu] 发图异常（{p.name}）：{e}")
        return False


def _send_files(target: str, group: bool, files):
    """把成果里的图片发回飞书；非图片（HTML/文档）跳过，路径已在文本里给过。"""
    if not files:
        return
    for path in files:
        if Path(path).suffix.lower() in _IMAGE_EXT:
            send_image(target, group, path)


# ════════════════════════════════════════════════
# 提醒 / 排期（写进 _PUSH_FILE，交给 _push_tick 到点发）
# ════════════════════════════════════════════════
def _new_item(text: str, target: str, group: bool) -> dict:
    import uuid
    return {"id": uuid.uuid4().hex[:8], "text": str(text or ""),
            "target": (target or "").strip(), "group": bool(group),
            "enabled": True, "created": time.strftime("%Y-%m-%d %H:%M:%S")}


def remind(text: str, delay: float = 0, at: float = 0,
           target: str = "", group: bool = True, id: str = "") -> dict:
    """稍后再发一条：delay 秒后 / 指定 at 时刻（epoch 秒）。

    两者都没给（delay<=0 且 at<=0）→ 立刻发。返回条目 dict；text 空 → 返回 None。
    """
    text = str(text or "").strip()
    if not text:
        return None
    now = time.time()
    if at and at > now + 0.5:
        stamp = at
    elif delay and delay > 0:
        stamp = now + float(delay)
    else:
        push(text, target=target, group=group)
        return {"id": id or "(立即)", "when": "", "text": text, "immediate": True}
    items = _load_json(_PUSH_FILE, [])
    if not isinstance(items, list):
        items = []
    it = _new_item(text, target, group)
    it["at"] = float(stamp)
    if id:
        it["id"] = str(id)
    items.append(it)
    _save_json(_PUSH_FILE, items)
    it["immediate"] = False
    it["when"] = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(stamp))
    return it


def schedule(text: str, when: str, weekday=None, target: str = "",
             group: bool = True, id: str = "") -> dict:
    """每天 HH:MM 定时发一条；weekday 给 [1..7]（周一=1）则只在那些天发。"""
    text = str(text or "").strip()
    hm = str(when or "").strip()
    if not text or not re.match(r"^\d{1,2}:\d{2}$", hm):
        return None
    hh, mm = (int(x) for x in hm.split(":"))
    if not (0 <= hh < 24 and 0 <= mm < 60):
        return None
    items = _load_json(_PUSH_FILE, [])
    if not isinstance(items, list):
        items = []
    it = _new_item(text, target, group)
    it["time"] = f"{hh:02d}:{mm:02d}"
    days = []
    if isinstance(weekday, (list, tuple)):
        for d in weekday:
            try:
                n = int(d)
                if 1 <= n <= 7:
                    days.append(n)
            except (TypeError, ValueError):
                continue
    if days:
        it["weekday"] = days
    if id:
        it["id"] = str(id)
    items.append(it)
    _save_json(_PUSH_FILE, items)
    return it


def pending() -> list:
    """看一眼还挂着的提醒 / 定时任务（一次性的已发过就不列了）。"""
    items = _load_json(_PUSH_FILE, [])
    if not isinstance(items, list):
        return []
    return [it for it in items if isinstance(it, dict) and it.get("enabled") is not False]


def cancel(id: str) -> bool:
    """按 id 取消一条提醒 / 定时任务。取消成功返回 True。"""
    key = str(id or "").strip()
    if not key:
        return False
    items = _load_json(_PUSH_FILE, [])
    if not isinstance(items, list):
        return False
    kept = [it for it in items if str(it.get("id") or "") != key]
    if len(kept) == len(items):
        return False
    _save_json(_PUSH_FILE, kept)
    return True


def _push_tick():
    """定时任务一轮：到点的条目推一次（字段语义同 qq_bot）。"""
    now_ts = time.time()
    now = time.localtime(now_ts)
    hm = time.strftime("%H:%M", now)
    today = time.strftime("%Y-%m-%d", now)
    wd = int(time.strftime("%u", now))                  # 周一=1 … 周日=7
    items = _load_json(_PUSH_FILE, [])
    if not isinstance(items, list):
        return
    changed = False
    for it in items:
        if not isinstance(it, dict) or it.get("enabled") is False:
            continue
        at = it.get("at")
        if at:
            try:
                due = float(at)
            except (TypeError, ValueError):
                continue
            if now_ts < due:
                continue
            ok = push(str(it.get("text") or ""),
                      target=str(it.get("target") or ""),
                      group=bool(it.get("group", True)))
            it["enabled"] = False
            changed = True
            print(f"[Feishu] 一次性推送「{it.get('id') or 'at'}」"
                  f"{'成功' if ok else '失败'}")
            continue
        if str(it.get("time") or "").strip() != hm:
            continue
        days = it.get("weekday")
        if isinstance(days, list) and days:
            try:
                if wd not in [int(d) for d in days]:
                    continue
            except Exception:                           # noqa: BLE001
                pass
        if it.get("last") == today:
            continue
        ok = push(str(it.get("text") or ""),
                  target=str(it.get("target") or ""),
                  group=bool(it.get("group", True)))
        if ok:
            it["last"] = today
            changed = True
        print(f"[Feishu] 定时推送「{it.get('id') or hm}」"
              f"{'成功' if ok else '失败（下个 tick 内重试）'}")
    if changed:
        _save_json(_PUSH_FILE, items)


def _push_loop():
    while True:
        try:
            _push_tick()
        except Exception as e:                          # noqa: BLE001
            print(f"[Feishu] 定时器出错：{e}")
        time.sleep(_PUSH_TICK)


def start_push_timer():
    """起定时任务守护线程（bot 没连上也照起，只是发不出去）。"""
    t = threading.Thread(target=_push_loop, name="feishu-push", daemon=True)
    t.start()
    return t


# ════════════════════════════════════════════════
# 事件处理（长连接推来的消息）
# ════════════════════════════════════════════════

def _record_kernel(text: str, reply: str, target: str, group: bool) -> None:
    """这一轮飞书问答落进 Kernel 文档的论坛层（与画布 / 钻头 / 论坛同一入口）。"""
    if not (text or reply):
        return
    try:
        from think import panel
        panel.kernel_ingest(
            text, reply or "", channel="feishu",
            target=("群" if group else "私聊") + (f":{target}" if target else ""))
    except Exception as e:                              # noqa: BLE001
        print(f"[Feishu] 落 Kernel 文档失败：{e}")


def _work(message_id: str, target: str, group: bool, text: str, specs: list):
    """工作线程里跑：下载附件 → 交给 CoCo → 把回复发回飞书。"""
    media = []
    for sp in specs:
        data = _download(message_id, sp.get("file_key"), sp.get("rtype") or "file")
        if not data:
            continue
        item = {"kind": sp.get("kind") or "image",
                "data": base64.b64encode(data).decode(),
                "name": sp.get("name") or ""}
        if sp.get("mime"):
            item["mime"] = sp["mime"]
        media.append(item)
    if not text and not media:
        return
    shown = text or f"[附件 {len(media)} 个]"
    _feed("in", shown, who=("群" if group else "私聊"), kind="chat")
    cb = _CALLBACK
    if cb is None:
        return
    try:
        with _ASK_LOCK:                                 # 串行，免得多条同时写历史
            result = cb(text, media)
    except Exception as e:                              # noqa: BLE001
        print(f"[Feishu] CoCo 回调出错：{e}")
        return
    reply, files = _unpack(result)
    if reply:
        push(reply, target=target, group=group)
    _send_files(target, group, files)
    _record_kernel(text, reply, target, group)


def _on_message_event(data) -> None:
    """收到消息事件：解析 → 记目标 → 起线程跑重活（绝不在事件循环里阻塞）。"""
    try:
        ev = data.event
        msg = ev.message
        sender_id = getattr(getattr(ev, "sender", None), "sender_id", None)
        open_id = (getattr(sender_id, "open_id", "") or "")
        chat_id = (getattr(msg, "chat_id", "") or "")
        chat_type = (getattr(msg, "chat_type", "") or "")
        group = chat_type != "p2p"
        target = chat_id if group else open_id
        mentions = getattr(msg, "mentions", None) or []
        text, specs = _parse_content(msg)
        if group and not mentions:                      # 群里只理 @ 了机器人的
            return
        if group:
            text = _strip_mentions(text)
        if not text and not specs:
            return
        _remember("chats" if group else "users", target)
        if not group and open_id:
            _remember("users", open_id)
        set_current_target(target, group)
        print(f"[Feishu] 收到{'群' if group else '私聊'}消息"
              f"（chat={chat_id or open_id}）：{text[:60]}（附件 {len(specs)} 个）")
        threading.Thread(
            target=_work,
            args=(getattr(msg, "message_id", "") or "", target, group, text, specs),
            daemon=True, name="feishu-work").start()
    except Exception as e:                              # noqa: BLE001
        print(f"[Feishu] 事件处理出错：{e}")


# ════════════════════════════════════════════════
# 本地 DeepSeek 会话：读 data/deepseek 里存好的一问一答
# ════════════════════════════════════════════════

_DEEPSEEK_DIR = Path(__file__).resolve().parent / "data" / "deepseek"
_DS_PIECE = 9000          # 单条问答正文给模型看的上限（超了截断）


def _ds_files() -> list:
    """data/deepseek 下的会话文件；*.raw.json 是抓下来的原样数据，不算会话。"""
    if not _DEEPSEEK_DIR.is_dir():
        return []
    return sorted(p for p in _DEEPSEEK_DIR.glob("*.json")
                  if not p.name.endswith(".raw.json"))


def deepseek_convs() -> list:
    """列出本地存下的 DeepSeek 会话：标题 / id / 条数 / 时间。"""
    rows = []
    for p in _ds_files():
        d = _load_json(p, {}) or {}
        rows.append({
            "file": p.name,
            "title": d.get("title") or p.stem,
            "id": d.get("id") or "",
            "url": d.get("url") or "",
            "message_count": d.get("message_count") or len(d.get("messages") or []),
            "created_at": d.get("created_at") or "",
            "updated_at": d.get("updated_at") or "",
        })
    return rows


def _ds_pick(name: str):
    """按标题 / id / 文件名 / 序号 找回一个会话文件；留空取第一个。找不到给 None。"""
    files = _ds_files()
    if not files:
        return None
    key = str(name or "").strip()
    if not key:
        return files[0]
    if key.isdigit():
        i = int(key) - 1
        return files[i] if 0 <= i < len(files) else None
    for p in files:
        d = _load_json(p, {}) or {}
        if key in (p.name, p.stem, str(d.get("title") or ""), str(d.get("id") or "")):
            return p
    low = key.lower()                               # 退一步：标题模糊命中
    for p in files:
        d = _load_json(p, {}) or {}
        if low in str(d.get("title") or "").lower() or low in p.stem.lower():
            return p
    return None


def deepseek_read(name: str = "", *, q: str = "", offset: int = 0, limit: int = 0) -> str:
    """读一个本地 DeepSeek 会话，返回一问一答纯文本。

    name 留空取第一个（一般只有一个）；q 非空只留正文含它的轮次；
    offset/limit 按轮次切。附件、联网检索、系统提示在导入时就没进来，这里只有问答。
    """
    if not _ds_files():
        return f"data/deepseek 里还没有会话（{_DEEPSEEK_DIR}）。"
    p = _ds_pick(name)
    if p is None:
        return f"没找到叫「{name}」的会话，用 op=list 看有哪些。"
    d = _load_json(p, {}) or {}
    msgs = list(d.get("messages") or [])
    head = (f"《{d.get('title') or p.stem}》  共 {len(msgs)} 条问答"
            + (f"  ·  更新 {d['updated_at']}" if d.get("updated_at") else ""))
    if d.get("url"):
        head += f"\n{d['url']}"
    if q:
        key = str(q).lower()
        msgs = [m for m in msgs if key in str(m.get("content") or "").lower()]
        if not msgs:
            return head + f"\n\n没有含「{q}」的轮次。"
    if offset:
        msgs = msgs[offset:]
    if limit:
        msgs = msgs[:limit]
    lines = [head, ""]
    for m in msgs:
        body = str(m.get("content") or "").strip()
        if len(body) > _DS_PIECE:
            body = body[:_DS_PIECE] + "…"
        lines.append("【我】" if m.get("role") == "user" else "【DeepSeek】")
        lines.append(body)
        lines.append("")
    return "\n".join(lines).strip()


# ════════════════════════════════════════════════
# 工具 Agent 循环（委托 qq_bot.run_agent，仅换渠道）
# ════════════════════════════════════════════════

def run_agent(text, chat_fn, schemas=None, dispatch_fn=None, resolve_fn=None,
              history=None, max_steps=100, system=AGENT_SYS, on_step=None, pid="feishu"):
    """工具 Agent 循环（语义同 qq_bot.run_agent，只是渠道 = 飞书）。

    四件套缺省走 qq_bridge —— 现取 think.tools，CoCo 运行时改了工具表立刻生效；
    桥的 pid 固定为 feishu，成果落在飞书专属工作区。channel="feishu" 让 relay
    信封 / 渲染 / 收口话术都按飞书来，链条推送也按飞书渠道路由。
    """
    import qq_bot
    if schemas is None or dispatch_fn is None or resolve_fn is None:
        import qq_bridge
        schemas = schemas if schemas is not None else qq_bridge.schemas
        dispatch_fn = dispatch_fn or (lambda n, a, t: qq_bridge.call(n, a, t, pid=pid))
        resolve_fn = resolve_fn or (lambda t: qq_bridge.resolve(t, pid=pid))
    return qq_bot.run_agent(
        text, chat_fn, schemas=schemas, dispatch_fn=dispatch_fn,
        resolve_fn=resolve_fn, history=history, max_steps=max_steps,
        system=system, on_step=on_step, pid=pid, channel="feishu")


# ════════════════════════════════════════════════
# 启动：后台线程跑长连接
# ════════════════════════════════════════════════

def _bind_ws_loop():
    """在专用线程里自建事件循环，并把 lark-oapi.ws 的模块级 loop 指过来。

    lark_oapi/ws/client.py 在**导入时**就取了模块级 loop（start() 里用它跑
    run_until_complete）。所以不能借主线程（Qt 那个）的 loop —— 必须在本线程
    新建一个并重绑，否则长连接会跑在别的线程的 loop 上，轻则报错重则卡死。
    """
    import asyncio
    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)
    try:
        import lark_oapi.ws.client as _wsc
        _wsc.loop = loop
    except Exception as e:                              # noqa: BLE001
        print(f"[Feishu] 绑定事件循环失败：{e}")
    return loop


def start_feishu_bot(app_id: str, app_secret: str, coco_callback,
                     open_id: str = ""):
    """后台线程里用长连接连飞书服务器；连不上也不影响 CoCo 本体。返回该线程（可空）。"""
    if not _HAVE_LARK:
        print("[Feishu] 未安装 lark-oapi，跳过飞书接入")
        return None
    if not (app_id and app_secret):
        print("[Feishu] 缺 app_id/app_secret，跳过飞书接入")
        return None

    global _CLIENT, _CALLBACK
    _CALLBACK = coco_callback
    try:
        _CLIENT = (lark.Client.builder().app_id(app_id).app_secret(app_secret)
                   .log_level(lark.LogLevel.INFO).build())
    except Exception as e:                              # noqa: BLE001
        print(f"[Feishu] 建 HTTP 客户端失败：{e}")
        _CLIENT = None
        return None
    if open_id:
        _remember("users", open_id)

    def run():
        global _ONLINE
        _bind_ws_loop()
        try:
            handler = (lark.EventDispatcherHandler.builder("", "")
                       .register_p2_im_message_receive_v1(_on_message_event)
                       .build())
            ws_client = lark.ws.Client(app_id, app_secret,
                                       log_level=lark.LogLevel.INFO,
                                       event_handler=handler)
            _ONLINE = True
            print("[Feishu] 正在后台连接飞书服务器（长连接）...")
            ws_client.start()                           # 同步阻塞，直到断开
        except Exception as e:                          # noqa: BLE001
            print(f"[Feishu] 连接中断：{e}")
        finally:
            _ONLINE = False

    thread = threading.Thread(target=run, daemon=True, name="feishu-bot")
    thread.start()
    start_push_timer()                                  # 定时任务一起跑
    try:                                                # 面板守望线程一起跑（盯主控页变化）
        from think import chain
        chain.start_watch()
    except Exception as e:                              # noqa: BLE001
        print(f"[Feishu] 链条守望未启动：{e}")
    print("[Feishu] 飞书机器人在后台尝试连接...")
    return thread
