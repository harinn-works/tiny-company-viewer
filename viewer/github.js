// TinyCompany ビューア：ブラウザ完結のための GitHub 接続層。
// 会社 repo（GitHub）の設定ファイルと Issues を読み、ビューア向けに整形する。
// レイアウト・設定・建物の保存は Contents API で repo にコミットする。
// 接続情報（repo・トークン・API base）は localStorage にだけ保存する。
// もともと server/server.mjs が担っていた処理のブラウザ移植版。整形の契約は
// server/CONTRACT.md の GET /api/company の形に一致させる。
(function () {
  const LS_KEY = 'tc-viewer-config-v1';

  function getConfig() {
    try {
      const c = JSON.parse(localStorage.getItem(LS_KEY) || 'null');
      if (c && c.repo && c.token) return { apiBase: 'https://api.github.com', ...c };
      return null;
    } catch { return null; }
  }
  function saveConfig(c) { localStorage.setItem(LS_KEY, JSON.stringify(c)); }

  // ---------- GitHub 層 ----------
  function apiBase(cfg) { return (cfg.apiBase || 'https://api.github.com').replace(/\/$/, ''); }
  async function gh(cfg, pathname, options = {}) {
    return fetch(apiBase(cfg) + pathname, {
      ...options,
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        Authorization: `Bearer ${cfg.token}`,
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...(options.headers || {}),
      },
    });
  }
  async function ghJson(cfg, pathname) {
    const r = await gh(cfg, pathname);
    if (!r.ok) throw new Error(`GitHub GET ${pathname} -> ${r.status}`);
    return r.json();
  }
  // 一覧 API の全ページ取得（Issue 一覧と Issue のコメントで共用）。per_page の
  // 上限（100件）を超える分は Link ヘッダの rel="next" を辿って逐次取得し、
  // 取得順のまま結合する（件数に上限を設けない）。
  // 取得の合間に新規 Issue やコメントが作られるとページ境界がずれて同じ項目が
  // 2ページに現れうるため、重複を取り除く（キーは Issue は番号、コメントは
  // 番号を持たないので id）。途中のページが失敗したら、部分データで描画せず
  // 例外を投げて呼び出し側のエラー経路に倒す。
  async function ghJsonAllPages(cfg, pathname) {
    const perPage = 100;
    const sep = pathname.includes('?') ? '&' : '?';
    const out = [];
    const seen = new Set();
    for (let page = 1; ; page++) {
      const r = await gh(cfg, `${pathname}${sep}page=${page}`);
      if (!r.ok) throw new Error(`GitHub GET ${pathname} (page ${page}) -> ${r.status}`);
      const items = await r.json();
      let added = 0;
      for (const it of items) {
        const key = it && typeof it.number === 'number' ? 'n:' + it.number
          : it && typeof it.id === 'number' ? 'i:' + it.id
          : null;
        if (key !== null) {
          if (seen.has(key)) continue;
          seen.add(key);
        }
        out.push(it);
        added++;
      }
      const link = (r.headers && r.headers.get('Link')) || '';
      const hasNext = link
        ? link.split(',').some(p => /rel="next"/.test(p))
        : items.length === perPage && added > 0;
      if (!hasNext) break;
    }
    return out;
  }
  const contentsUrl = (cfg, p) =>
    `/repos/${cfg.repo}/contents/${p.split('/').map(encodeURIComponent).join('/')}`;
  function b64decodeText(b64) {
    const bin = atob((b64 || '').replace(/\s/g, ''));
    const bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  }
  function b64encodeText(text) {
    const bytes = new TextEncoder().encode(text);
    let bin = '';
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return btoa(bin);
  }
  async function getRepoFile(cfg, p) {
    const r = await gh(cfg, contentsUrl(cfg, p));
    if (r.status === 404) return null;
    if (!r.ok) { const e = new Error(`GitHub GET contents ${p} -> ${r.status}`); e.status = r.status; throw e; }
    const j = await r.json();
    return { text: b64decodeText(j.content), sha: j.sha };
  }
  async function mapPool(items, size, fn) {
    const out = new Array(items.length);
    let idx = 0;
    await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
      while (idx < items.length) {
        const i = idx++;
        out[i] = await fn(items[i], i);
      }
    }));
    return out;
  }

  // ---------- 整形（server.mjs から移植） ----------
  const BODY_FIELDS = ['担当', 'チャット', '親', 'やること', '成果物', '承認待ちの内容', '報告先', '報告文'];
  function parseBody(body) {
    const fields = {};
    if (!body) return fields;
    let current = null;
    const headingField = new RegExp(`^#{1,6}\\s*(${BODY_FIELDS.join('|')})(?:（.*）|\\(.*\\))?\\s*$`);
    for (const line of body.split('\n')) {
      const m = line.match(new RegExp(`^(${BODY_FIELDS.join('|')})[：:]\\s?(.*)$`));
      if (m) {
        current = m[1];
        fields[current] = m[2];
        continue;
      }
      const h = line.match(headingField);
      if (h) {
        // 見出し形式（## 担当 の次の行が値）にも対応する
        current = h[1];
        if (fields[current] === undefined) fields[current] = '';
        continue;
      }
      if (/^#{1,6}(\s|$)/.test(line)) {
        // 見出し行で節を区切る。ただし「#16 の子」のような Issue 参照は見出しではない
        // （# の直後に数字が続く）ので、値として現在の項目へ取り込む（親の宣言がこの形）
        current = null;
      } else if (current) {
        fields[current] = (fields[current] + '\n' + line).trim();
      }
    }
    for (const k of Object.keys(fields)) fields[k] = fields[k].trim();
    return fields;
  }
  function extractUrl(text) {
    if (!text) return { label: text, url: null };
    const m = text.match(/(?:https?|codex):\/\/[^\s）)]+/);
    if (!m) return { label: text, url: null };
    const label = (text.slice(0, m.index) + text.slice(m.index + m[0].length)).trim() || m[0];
    return { label, url: m[0] };
  }
  function parsePreCheck(comments) {
    const hits = (comments || []).filter(c => (c.body || '').includes('一次確認'));
    if (!hits.length) return null;
    const c = hits[hits.length - 1];
    const lines = (c.body || '').split('\n').map(l => l.trim());
    const stripItem = l => l.replace(/^[-・]\s?/, '').trim();
    function collect(keyword, stopWords) {
      const i = lines.findIndex(l => stripItem(l).startsWith(keyword));
      if (i < 0) return '';
      const first = stripItem(lines[i]).slice(keyword.length).replace(/^[：:]\s?/, '').trim();
      const parts = first ? [first] : [];
      if (!first) {
        for (let j = i + 1; j < lines.length; j++) {
          const t = stripItem(lines[j]);
          if (!t) continue;
          if (stopWords.some(w => t.startsWith(w))) break;
          if (/^#{1,6}\s/.test(lines[j])) break;
          parts.push(t);
        }
      }
      return parts.join('／').replace(/^／+/, '').trim();
    }
    const recommend = collect('推奨', ['懸念', '確認したこと']);
    const concerns = collect('懸念', ['テスト観点', '判断ポイント', 'その他']);
    if (!recommend && !concerns) {
      const firstLine = lines.filter(Boolean)[0] || '';
      return { by: (c.user && c.user.login) || '', recommend: stripItem(firstLine), concerns: '' };
    }
    return { by: (c.user && c.user.login) || '', recommend, concerns };
  }
  function keyByLabel(defs, labelNames) {
    for (const [key, def] of Object.entries(defs || {})) {
      if (def && def.label && labelNames.includes(def.label)) return key;
    }
    return null;
  }

  // 差分取得のための前回データ。Issue だけが変わったときは、設定ファイル類を
  // 取り直さず、前回以降に更新された Issue だけを混ぜ込んで整形し直す。
  // 消えた Issue やラベル名の変更など差分で拾えない変化は、定期的な全取得
  // （呼び出し側の安全網）で取り込む。
  let companyState = null; // { repo, raw, settings, building, layouts, sinceIso }
  const parentCache = new Map(); // repo#番号 -> サブIssueリンクの親（差分取得用）

  // raw（Issue 一覧の生データ）をビューア向けに整形する。
  // changedSet が null なら全件対象、Set なら差分で変わった Issue の番号集合。
  async function shapeCompany(cfg, raw, settings, building, layouts, onPreChecks, changedSet) {
    const list = raw.filter(i => !i.pull_request);
    const roomPrefix = (settings.labelPrefixes && settings.labelPrefixes.room) || 'room:';

    const provisional = list.map(iss => {
      const labelNames = (iss.labels || []).map(l => (typeof l === 'string' ? l : l.name));
      return {
        iss,
        parent: null,
        seat: keyByLabel(settings.seats, labelNames),
        status: keyByLabel(settings.statuses, labelNames),
        room: (() => {
          const rl = labelNames.find(n => n.startsWith(roomPrefix));
          return rl ? rl.slice(roomPrefix.length) : null;
        })(),
        hidden: labelNames.includes('非表示'),
      };
    });
    const fieldsList = provisional.map(p => parseBody(p.iss.body || ''));
    const declaredOf = f => {
      const t = f['親'];
      if (!t) return null;
      const m = String(t).match(/#(\d+)/);
      return m ? Number(m[1]) : null;
    };

    // サブIssueリンクの親。階層の正ではなくなったが、本文の「親」宣言が無い
    // Issue への移行の橋渡しとして使うため、取得自体は残す（設計B、#46）。
    // ただし聞くのは「開いていて、親宣言が無い」Issue だけに絞る。宣言がある
    // Issue ではリンクは使われず、閉じた Issue は非表示でボードに出ないため、
    // 全件分を毎回聞くと Issue の総数に比例して読み込みが遅くなる。
    await mapPool(provisional, 6, async (p, i) => {
      if (p.iss.state !== 'open' || declaredOf(fieldsList[i]) !== null) return;
      const key = cfg.repo + '#' + p.iss.number;
      // 差分取得では、変わっていない Issue の親リンクは前回の結果を使い回す。
      if (changedSet && !changedSet.has(p.iss.number) && parentCache.has(key)) {
        p.parent = parentCache.get(key);
        return;
      }
      const r = await gh(cfg, `/repos/${cfg.repo}/issues/${p.iss.number}/parent`);
      if (!r.ok) return;
      const j = await r.json();
      p.parent = j && j.number ? j.number : null;
      parentCache.set(key, p.parent);
    });

    // ---------- 親子の解決：正は本文の「親」宣言（設計B、#46） ----------
    // 宣言（「## 親」の節／「親：#N」の行）にある最初の #番号が親になる。
    // 宣言が実リンクと食い違ったら宣言が勝つ。宣言先が存在しない・別部屋
    // （room が子と異なる）・循環しているときは、その親子関係は無効（親なし）
    // として扱い、理由を parentNote に残す（表示は詳細パネルの親の行だけ）。
    // 宣言が無い Issue に限り、橋渡しとしてサブIssueリンクの親を使い、
    // その場合は「リンクのみ（宣言なし）」の注記を残す。
    const idxByNum = new Map(provisional.map((p, i) => [p.iss.number, i]));
    const resolvedParent = new Array(provisional.length).fill(null);
    const parentNote = new Array(provisional.length).fill(null);
    const candIdx = new Map(); // index -> 宣言による親の番号（存在・部屋の検証済み）
    provisional.forEach((p, i) => {
      const d = declaredOf(fieldsList[i]);
      if (d === null) return;
      if (!idxByNum.has(d)) { parentNote[i] = `宣言された親 #${d} は見つかりません`; return; }
      if (provisional[idxByNum.get(d)].room !== p.room) { parentNote[i] = '親は別の部屋です'; return; }
      candIdx.set(i, d);
    });
    // 循環検出：候補を辿って輪に入っている Issue は候補を取り消す。
    // 輪の外から輪を指す Issue は、輪側が親なしになることで辿れるようになるため残す。
    const cyclic = new Set();
    for (const start of candIdx.keys()) {
      const seen = new Map();
      const path = [];
      let cur = start;
      while (cur !== undefined && candIdx.has(cur)) {
        if (seen.has(cur)) {
          for (let k = seen.get(cur); k < path.length; k++) cyclic.add(path[k]);
          break;
        }
        seen.set(cur, path.length);
        path.push(cur);
        cur = idxByNum.get(candIdx.get(cur));
      }
    }
    for (const i of cyclic) { candIdx.delete(i); parentNote[i] = '親が循環しています'; }
    provisional.forEach((p, i) => {
      if (declaredOf(fieldsList[i]) !== null) {
        resolvedParent[i] = candIdx.has(i) ? candIdx.get(i) : null;
      } else if (p.parent != null) {
        resolvedParent[i] = p.parent;
        parentNote[i] = 'リンクのみ（宣言なし）';
      }
    });
    // 一次確認は詳細パネルにだけ出す情報なので、描画を待たせない。
    // 取得は裏で進め、届いたら onPreChecks（番号→一次確認の Map）で知らせる。
    // 取得に失敗してもボードの更新自体は止めない（一次確認が欠けるだけ）。
    const preCheckPromise = mapPool(provisional, 6, async p => {
      if (p.status !== 'waiting_review') return null;
      if (changedSet && !changedSet.has(p.iss.number)) return null;
      // 一次確認は「一次確認を含む最新のコメント」が対象（parsePreCheck）。コメントが
      // 100件を超える Issue では最新の一次確認が先頭ページに無いため、Issue 本体と
      // 同様に全ページ取得する（#56）。
      const comments = await ghJsonAllPages(cfg, `/repos/${cfg.repo}/issues/${p.iss.number}/comments?per_page=100`);
      return parsePreCheck(comments);
    });
    if (onPreChecks) {
      preCheckPromise.then(arr => {
        const map = new Map();
        provisional.forEach((p, i) => { if (arr[i]) map.set(p.iss.number, arr[i]); });
        if (map.size) onPreChecks(map);
      }).catch(() => {});
    }

    const issues = provisional.map((p, i) => {
      const f = fieldsList[i];
      const chat = f['チャット'] ? extractUrl(f['チャット']) : null;
      const reportTo = f['報告先']
        ? (() => { const u = extractUrl(f['報告先']); return { name: u.label, chat: u.url }; })()
        : null;
      // seat 欠けの検知（#50）：部屋ラベルとチャット URL があるのに seat ラベルが
      // 無い Issue は、その人がビューアに一切表示されず異常に気づけない（2026-11-10
      // の実例）。親の注記（parentNote）と同方式で、詳細パネルにだけ出す注記を持たせる。
      // 部屋に属さない Issue（社長・秘書の常設など room が無いもの）と、チャット
      // URL の無い Issue（人ではないもの）は対象にしない。seat ラベルの値が
      // settings の定義に無い場合も seat が null になるため、打ち間違いも拾える。
      const seatNote = p.room && chat && chat.url && !p.seat
        ? 'seat ラベルがありません。この Issue はボードに表示されません'
        : null;
      return {
        number: p.iss.number,
        title: p.iss.title,
        state: p.iss.state,
        url: p.iss.html_url,
        updatedAt: p.iss.updated_at || null,
        seat: p.seat,
        seatNote,
        status: p.status,
        hidden: p.hidden,
        room: p.room,
        parent: resolvedParent[i],
        parentNote: parentNote[i],
        assignee: f['担当'] || null,
        chat,
        out: f['成果物'] || null,
        ask: f['承認待ちの内容'] && !/^なし([。、（(]|$)/.test(f['承認待ちの内容']) ? f['承認待ちの内容'] : null,
        reportTo,
        preCheck: null, // 後から onPreChecks で届く
        body: p.iss.body || '',
      };
    });

    return {
      repo: cfg.repo,
      fetchedAt: new Date().toISOString(),
      settings, building, layouts, issues,
    };
  }

  async function loadCompany(cfg, onPreChecks, opts) {
    const fetchStart = new Date(Date.now() - 5000); // 時計のずれ対策に少し遡る
    // 差分取得：前回データがあり、Issue の変化だけが疑われるとき。
    // 失敗したら全取得に倒す（更新が止まるより重い方がまし）。
    if (opts && opts.diff && companyState && companyState.repo === cfg.repo) {
      try {
        const changed = await ghJsonAllPages(cfg,
          `/repos/${cfg.repo}/issues?state=all&since=${encodeURIComponent(companyState.sinceIso)}&per_page=100`);
        const byNum = new Map(companyState.raw.map(i => [i.number, i]));
        const changedSet = new Set();
        for (const iss of changed) {
          if (iss.pull_request) continue;
          byNum.set(iss.number, iss);
          changedSet.add(iss.number);
        }
        const raw = [...byNum.values()];
        const data = await shapeCompany(cfg, raw, companyState.settings,
          companyState.building, companyState.layouts, onPreChecks, changedSet);
        companyState = { ...companyState, raw, sinceIso: fetchStart.toISOString() };
        return data;
      } catch (e) { /* 全取得へフォールバック */ }
    }
    // 全取得：設定ファイルと Issue 一覧は互いに依存しないので並行に取得する。
    // 直列に待つと往復の回数だけ初回表示と再取得が遅くなる。
    // レイアウトは building が届き次第、Issue 一覧の取得と重ねて取る。
    const settingsP = getRepoFile(cfg, 'board/settings.json');
    const buildingP = getRepoFile(cfg, 'board/building.json');
    const rawP = ghJsonAllPages(cfg, `/repos/${cfg.repo}/issues?state=all&per_page=100`);
    const buildingF = await buildingP;
    if (!buildingF) throw new Error('board/building.json not found');
    const building = JSON.parse(buildingF.text);
    const layoutsP = (async () => {
      const layouts = {};
      await Promise.all((building.rooms || []).map(async room => {
        const f = await getRepoFile(cfg, `rooms/${room.id}/layout.json`);
        if (f) layouts[room.id] = JSON.parse(f.text);
      }));
      return layouts;
    })();
    const [settingsF, raw, layouts] = await Promise.all([settingsP, rawP, layoutsP]);
    if (!settingsF) throw new Error('board/settings.json not found');
    const settings = JSON.parse(settingsF.text);
    const data = await shapeCompany(cfg, raw, settings, building, layouts, onPreChecks, null);
    companyState = { repo: cfg.repo, raw, settings, building, layouts, sinceIso: fetchStart.toISOString() };
    return data;
  }

  // ---------- 変更の見張り（ETag の条件付きリクエスト） ----------
  // 「変更なし（304）」の応答は GitHub の回数制限に数えられないため、
  // 数秒ごとに軽く確認して、変わったときだけ loadCompany を呼ぶための仕組み。
  const probeEtags = {};
  async function probeOne(cfg, key, pathname) {
    // 初回は必ず不一致になる値を送って 200 を受け取り、ETag を基準として記録する。
    // （ヘッダーを送らないとブラウザが自身のキャッシュの ETag で再検証してしまい、
    //   こちらの基準とずれて変更を取りこぼすため）
    const headers = { 'If-None-Match': probeEtags[key] || '"tc-prime-none"' };
    let r;
    try {
      r = await gh(cfg, pathname, { headers, cache: 'no-cache' });
    } catch (e) { return false; }
    if (r.status === 304) return false;
    if (!r.ok) return false;
    const et = r.headers.get('ETag');
    const had = Object.prototype.hasOwnProperty.call(probeEtags, key);
    if (et) probeEtags[key] = et;
    return had; // 初回は基準（ETag の記録）作りのみで、変更とはみなさない
  }
  async function probeChanges(cfg) {
    const issuesChanged = await probeOne(cfg, cfg.repo + '|issues',
      `/repos/${cfg.repo}/issues?state=all&per_page=100`);
    const headChanged = await probeOne(cfg, cfg.repo + '|head',
      `/repos/${cfg.repo}/commits?per_page=1`);
    // 更新順の先頭1件も見る：作成順ページの ETag だけでは、古い Issue の変更
    // （ラベル付け替え等）が初回ページに映らず、安全網（120秒）まで拾えないため。
    const updatedChanged = await probeOne(cfg, cfg.repo + '|updated',
      `/repos/${cfg.repo}/issues?state=all&sort=updated&direction=desc&per_page=1`);
    return { issues: issuesChanged || updatedChanged, commit: headChanged };
  }

  // 「非表示」ラベルの付け外し（キャラの表示・非表示の切り替え）
  async function setIssueHidden(cfg, number, hidden) {
    if (hidden) {
      const r = await gh(cfg, `/repos/${cfg.repo}/issues/${number}/labels`, {
        method: 'POST', body: JSON.stringify({ labels: ['非表示'] }),
      });
      if (!r.ok) throw new Error(`add label -> ${r.status}`);
    } else {
      const r = await gh(cfg, `/repos/${cfg.repo}/issues/${number}/labels/${encodeURIComponent('非表示')}`, {
        method: 'DELETE',
      });
      if (!r.ok && r.status !== 404) throw new Error(`remove label -> ${r.status}`);
    }
    return true;
  }

  // ---------- 保存（server.mjs の POST /api/files と同じ制限） ----------
  const WRITE_OK = /^board\/(settings|building)\.json$|^rooms\/[A-Za-z0-9._-]+\/layout\.json$/;
  async function saveFile(cfg, filePath, content) {
    if (!WRITE_OK.test(filePath)) throw new Error('path not allowed: ' + filePath);
    if (content === null || typeof content !== 'object') throw new Error('content must be a JSON object');
    const existing = await getRepoFile(cfg, filePath);
    const payload = {
      message: `Update ${filePath} via TinyCompany viewer`,
      content: b64encodeText(JSON.stringify(content, null, 2) + '\n'),
    };
    if (existing) payload.sha = existing.sha;
    const r = await gh(cfg, contentsUrl(cfg, filePath), { method: 'PUT', body: JSON.stringify(payload) });
    if (!r.ok) throw new Error(`GitHub PUT ${filePath} -> ${r.status}`);
    const j = await r.json();
    return { ok: true, commit: j.commit && j.commit.sha };
  }

  // 接続の検証。失敗は種類（kind）つきで投げ、画面側が種類ごとに案内を出し分ける。
  // kind: repo=リポジトリが見つからない（アクセス権なしも GitHub は 404 を返す）／
  // token=トークンが無効／network=通信できない／nosettings=会社の設定ファイルがない／
  // other=判別できない（ステータスつき）
  async function validate(cfg) {
    const fail = (kind, status) => {
      const e = new Error('validate failed: ' + kind);
      e.kind = kind;
      if (status) e.status = status;
      throw e;
    };
    let r;
    try {
      r = await gh(cfg, `/repos/${cfg.repo}`);
    } catch (e) {
      fail('network');
    }
    if (r.status === 404) fail('repo');
    if (r.status === 401) fail('token');
    if (!r.ok) fail('other', r.status);
    let f;
    try {
      f = await getRepoFile(cfg, 'board/settings.json');
    } catch (e) {
      if (e && e.status === 401) fail('token');
      if (e && e.status) fail('other', e.status);
      fail('network');
    }
    if (!f) fail('nosettings');
    return true;
  }

  window.TCGitHub = { getConfig, saveConfig, loadCompany, saveFile, validate, probeChanges, setIssueHidden };
})();
