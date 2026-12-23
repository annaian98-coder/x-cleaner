// 아카이브 파싱, 필터, CSV. 브라우저와 Node 테스트 양쪽에서 돈다.
(function (root) {
  const XC = (root.XC = root.XC || {});

  const TWITTER_EPOCH = 1288834974657n;
  const SNOWFLAKE_MIN = 30000000000000000n; // 2010년 11월 이전 ID에는 시간이 들어 있지 않다.

  // 글에 붙은 미디어 종류. 움직이는 GIF는 동영상으로 본다. 정보가 없으면 null.
  XC.mediaOf = function (legacy) {
    if (!legacy) return null;
    const list = (legacy.extended_entities && legacy.extended_entities.media) || (legacy.entities && legacy.entities.media) || [];
    const m = { photo: false, video: false };
    for (const x of list) {
      if (x.type === "photo") m.photo = true;
      else if (x.type === "video" || x.type === "animated_gif") m.video = true;
    }
    return m;
  };

  XC.TYPE_LABEL = { tweet: "게시물", reply: "답글", retweet: "재게시", like: "마음" };
  XC.TYPES = ["tweet", "reply", "retweet", "like"];

  XC.idToDate = function (id) {
    try {
      const n = BigInt(id);
      if (n < SNOWFLAKE_MIN) return null;
      return new Date(Number((n >> 22n) + TWITTER_EPOCH));
    } catch (e) {
      return null;
    }
  };

  // "window.YTD.tweets.part0 = [ ... ]" 형식의 파일 하나를 읽는다.
  XC.parseArchiveText = function (text) {
    const eq = text.indexOf("=");
    if (eq < 0) throw new Error("아카이브 형식이 아닙니다");
    const head = text.slice(0, eq);
    const m = head.match(/window\.YTD\.([\w-]+)\.part\d+/);
    if (!m) throw new Error("아카이브 형식이 아닙니다");
    const body = text.slice(eq + 1).trim().replace(/;\s*$/, "");
    return { kind: m[1], data: JSON.parse(body) };
  };

  function tweetToItem(raw) {
    const t = raw.tweet || raw;
    const id = t.id_str || t.id;
    if (!id) return null;
    const text = t.full_text || t.text || "";
    let type = "tweet";
    if (/^RT @/.test(text)) type = "retweet";
    else if (t.in_reply_to_status_id_str || t.in_reply_to_status_id) type = "reply";
    const d = t.created_at ? new Date(t.created_at) : XC.idToDate(id);
    const likes = t.favorite_count != null ? Number(t.favorite_count) : null;
    return {
      id: String(id),
      type,
      date: d && !isNaN(d) ? d.toISOString() : null,
      text,
      likes: Number.isFinite(likes) ? likes : null,
      selfLiked: t.favorited === true || t.favorited === "true",
      media: XC.mediaOf(t),
      replyTo: t.in_reply_to_status_id_str ? String(t.in_reply_to_status_id_str) : null,
      src: "archive",
    };
  }

  function likeToItem(raw) {
    const l = raw.like || raw;
    const id = l.tweetId;
    if (!id) return null;
    const d = XC.idToDate(id); // 마음 누른 날이 아니라 원글이 올라온 날
    return {
      id: String(id),
      type: "like",
      date: d ? d.toISOString() : null,
      text: l.fullText || "",
      likes: null,
      src: "archive",
    };
  }

  // 파싱된 파일 하나를 항목 배열로 바꾼다. 관련 없는 파일이면 null.
  XC.archiveToItems = function (parsed) {
    const { kind, data } = parsed;
    if (!Array.isArray(data)) return null;
    if (kind === "tweets" || kind === "tweet") return data.map(tweetToItem).filter(Boolean);
    if (kind === "like") return data.map(likeToItem).filter(Boolean);
    return null;
  };

  XC.itemKey = (it) => `${it.type}:${it.id}`;

  XC.mergeItems = function (base, add) {
    const map = new Map(base.map((it) => [XC.itemKey(it), it]));
    for (const it of add) {
      const old = map.get(XC.itemKey(it));
      if (!old) map.set(XC.itemKey(it), it);
      // 같은 글이 여러 탭에 나오면 미디어 표시를 합친다.
      else if (it.media) old.media = { photo: !!(old.media && old.media.photo) || it.media.photo, video: !!(old.media && old.media.video) || it.media.video };
    }
    return [...map.values()];
  };

  // 사진·동영상 탭에 나온 글인데 미디어 정보를 못 읽었으면 그 탭의 미디어가 있는 글로 본다.
  XC.tagMedia = function (items, tab) {
    if (tab !== "photos" && tab !== "videos") return items;
    return items.map((it) => (it.media && (it.media.photo || it.media.video) ? it : { ...it, media: { photo: tab === "photos", video: tab === "videos" } }));
  };

  // 켠 종류(tweet, reply, retweet, like, photo, video) 중 하나라도 해당하면 true.
  XC.matchTargets = function (it, targets) {
    if (targets.has(it.type)) return true;
    if (it.type !== "tweet" && it.type !== "reply") return false;
    return !!it.media && ((targets.has("photo") && !!it.media.photo) || (targets.has("video") && !!it.media.video));
  };

  XC.splitKeywords = (s) =>
    (s || "")
      .split(/[,\n]/)
      .map((w) => w.trim().toLowerCase())
      .filter(Boolean);

  // "https://x.com/a/status/123/photo/1", "123" 같은 입력에서 글 ID만 뽑는다.
  XC.parseIds = function (s) {
    const ids = new Set();
    for (const tok of (s || "").split(/[\s,]+/)) {
      const m = tok.match(/status(?:es)?\/(\d+)/) || tok.match(/^(\d{6,})$/);
      if (m) ids.add(m[1]);
    }
    return ids;
  };

  // 남길 타래: 첫 글로 지정한 글과, 그 아래로 이어진 내 글(답글)을 찾는다.
  // - 요청으로 불러온 글은 대화의 첫 글 ID(conv)가 있어서 바로 알 수 있다.
  // - 아카이브 글은 답글 대상(replyTo)을 따라 올라가며 잇는다.
  // threadIds는 바로 실행처럼 조금씩 나눠 거를 때도 이어지도록 밖에서 넘겨받아 계속 쓴다.
  const byIdAsc = (a, b) => {
    try {
      const x = BigInt(a.id);
      const y = BigInt(b.id);
      return x < y ? -1 : x > y ? 1 : 0;
    } catch (e) {
      return 0;
    }
  };
  function markThreads(items, roots, threadIds) {
    for (const r of roots) threadIds.add(r);
    const mine = items.filter((it) => it.type === "tweet" || it.type === "reply").sort(byIdAsc);
    // 답글은 항상 대상 글보다 나중(ID가 큼)이므로 오래된 글부터 보면 한 번에 이어진다.
    for (const it of mine) {
      if (threadIds.has(it.id) || (it.conv && roots.has(it.conv)) || (it.replyTo && threadIds.has(it.replyTo))) threadIds.add(it.id);
    }
    return threadIds;
  }

  // f: { types, targets(Set, 없으면 전부), from, to, include, exclude, keepMinLikes, keepIds, keepThreads, threadIds(Set), keepPinned, pinnedIds(Set), keepSelfLiked }
  // from/to는 "YYYY-MM-DD", 둘 다 그 날을 포함한다(사용자 현지 시간 기준).
  XC.filterItems = function (items, f) {
    const types = new Set(f.types || XC.TYPES);
    const from = f.from ? new Date(f.from + "T00:00:00").getTime() : null;
    const to = f.to ? new Date(f.to + "T23:59:59.999").getTime() : null;
    const inc = XC.splitKeywords(f.include);
    const exc = XC.splitKeywords(f.exclude);
    const keepMin = f.keepMinLikes === "" || f.keepMinLikes == null ? null : Number(f.keepMinLikes);
    const keep = XC.parseIds(f.keepIds);
    const roots = XC.parseIds(f.keepThreads);
    const threadIds = roots.size ? markThreads(items, roots, f.threadIds || new Set()) : null;
    const stats = { noDate: 0, thread: 0, threadUnknown: 0, offTarget: 0 };
    const out = items.filter((it) => {
      if (!types.has(it.type)) return false;
      if (f.targets && !XC.matchTargets(it, f.targets)) {
        stats.offTarget++;
        return false; // 고르지 않은 종류
      }
      if (keep.has(it.id)) return false;
      const mine = it.type === "tweet" || it.type === "reply";
      if (threadIds && mine) {
        if (threadIds.has(it.id)) {
          stats.thread++;
          return false; // 남길 타래에 속한 글
        }
        // 화면에서 읽은 답글은 어느 글에 단 답글인지 알 수 없다. 혹시 타래일 수 있으니 지우지 않는다.
        if (it.type === "reply" && !it.conv && !it.replyTo) {
          stats.threadUnknown++;
          return false;
        }
      }
      if (f.keepPinned && mine && f.pinnedIds && f.pinnedIds.has(it.id)) return false; // 고정한 글
      if (f.keepSelfLiked && mine && it.selfLiked) return false; // 내가 마음 누른 내 글
      if (f.keepPhoto && mine && it.media && it.media.photo) return false; // 사진 있는 내 글. 재게시와 마음에는 적용하지 않는다
      if (f.keepVideo && mine && it.media && it.media.video) return false; // 동영상 있는 내 글
      if (from != null || to != null) {
        if (!it.date) {
          stats.noDate++;
          return false; // 날짜를 모르면 지우지 않는다.
        }
        const t = new Date(it.date).getTime();
        if (from != null && t < from) return false;
        if (to != null && t > to) return false;
      }
      const text = (it.text || "").toLowerCase();
      if (inc.length && !inc.some((w) => text.includes(w))) return false;
      if (exc.length && exc.some((w) => text.includes(w))) return false;
      if (keepMin != null && Number.isFinite(keepMin) && it.type !== "like" && it.likes != null && it.likes >= keepMin) return false;
      return true;
    });
    out.stats = stats;
    return out;
  };

  XC.countByType = function (items) {
    const c = { tweet: 0, reply: 0, retweet: 0, like: 0 };
    for (const it of items) c[it.type] = (c[it.type] || 0) + 1;
    return c;
  };

  XC.statusUrl = (id) => `https://x.com/i/status/${id}`;

  XC.toCsv = function (items, extra) {
    const esc = (v) => {
      const s = v == null ? "" : String(v);
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const cols = ["id", "종류", "날짜", "마음수", "주소", "내용"].concat(extra ? ["사유"] : []);
    const rows = items.map((it) =>
      [it.id, XC.TYPE_LABEL[it.type] || it.type, it.date || "", it.likes ?? "", XC.statusUrl(it.id), it.text]
        .concat(extra ? [it.reason || ""] : [])
        .map(esc)
        .join(",")
    );
    return "﻿" + [cols.join(",")].concat(rows).join("\r\n");
  };
})(typeof window !== "undefined" ? window : globalThis);
