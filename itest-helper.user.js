// ==UserScript==
// @name         iTEST 答题助手
// @namespace    https://github.com/itest-helper
// @version      2.3.0
// @description  iTEST 作答页提取题目（单词填空/选词填空/选择题/阅读/听力）并调用大模型给出答案，支持自动填入、自动翻页；听力可自动转写音频；答题自动入库
// @author       DSH
// @match        *://*.unipus.cn/*
// @match        *://itestcloud.unipus.cn/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      api.deepseek.com
// @connect      api.siliconflow.cn
// @connect      *
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  /* =====================================================================
   * 0. 基础配置
   * ===================================================================== */

  const VERSION = '2.3.0';
  const CFG_KEY = 'itest-vocab-cfg';
  const BANK_KEY = 'itest-vocab-bank';

  const DEFAULTS = {
    apiBase: 'https://api.deepseek.com',
    model: 'deepseek-chat',
    // 
    apiKey: '',       // 首次使用请在面板「设置」里填写
    autoFill: false,   // 拿到答案后自动填入页面
    autoNext: false,   // 填入后自动点页面上的「下一题」
    autoSolve: true,   // 换题后自动请求答案
    // 听力转写（OpenAI 兼容 /audio/transcriptions）。硅基流动有免费额度
    asrBase: 'https://api.siliconflow.cn/v1',
    asrModel: 'FunAudioLLM/SenseVoiceSmall',
    asrKey: '',       // 听力题才需要，填硅基流动等 ASR 服务的 Key
  };

  const cfg = Object.assign({}, DEFAULTS, readJSON(CFG_KEY, {}));
  // 老配置里如果 asrKey 是空的，用默认值补上
  if (!cfg.asrKey) cfg.asrKey = DEFAULTS.asrKey;

  function readJSON(key, fallback) {
    try {
      const v = GM_getValue(key, undefined);
      if (v === undefined || v === null) return fallback;
      return typeof v === 'string' ? JSON.parse(v) : v;
    } catch (e) {
      try {
        const v = localStorage.getItem(key);
        return v ? JSON.parse(v) : fallback;
      } catch (e2) { return fallback; }
    }
  }

  function writeJSON(key, value) {
    try { GM_setValue(key, value); } catch (e) {
      try { localStorage.setItem(key, JSON.stringify(value)); } catch (e2) { /* ignore */ }
    }
  }

  /* =====================================================================
   * 1. 通用 DOM 小工具
   * ===================================================================== */

  const $ = (sel, root) => (root || document).querySelector(sel);

  function isHidden(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.tagName === 'BODY' || el.tagName === 'HTML') return false;
    if (el.offsetParent !== null) return false;
    const cs = getComputedStyle(el);
    return cs.position !== 'fixed' && cs.display !== 'contents';
  }

  // React 受控输入必须走原生 setter，否则 value 改了但状态没变
  function setInputValue(el, value) {
    if (!el) return false;
    try {
      if (el.isContentEditable) {
        el.textContent = value;
      } else {
        const proto = Object.getPrototypeOf(el);
        const desc = Object.getOwnPropertyDescriptor(proto, 'value');
        if (desc && desc.set) desc.set.call(el, value);
        else el.value = value;
      }
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.dispatchEvent(new Event('keyup', { bubbles: true }));
      return true;
    } catch (e) {
      console.warn('[iTEST助手] 填值失败', e);
      return false;
    }
  }

  function toast(msg, ms) {
    const t = document.createElement('div');
    t.setAttribute('data-itest-helper', 'toast');
    t.textContent = msg;
    t.style.cssText = 'position:fixed;z-index:2147483647;left:50%;top:20px;transform:translate(-50%,-6px);' +
      'background:rgba(15,23,42,.92);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);color:#f8fafc;' +
      'padding:9px 16px;border-radius:999px;font:500 13px/1.4 -apple-system,"Segoe UI","Microsoft YaHei",system-ui,sans-serif;' +
      'box-shadow:0 10px 30px rgba(15,23,42,.24),0 0 0 1px rgba(255,255,255,.08);opacity:0;' +
      'transition:opacity .18s ease,transform .18s ease;pointer-events:none';
    document.body.appendChild(t);
    requestAnimationFrame(() => { t.style.opacity = '1'; t.style.transform = 'translate(-50%,0)'; });
    setTimeout(() => {
      t.style.opacity = '0';
      t.style.transform = 'translate(-50%,-6px)';
      setTimeout(() => t.remove(), 220);
    }, ms || 1800);
  }

  /* =====================================================================
   * 2. 题目提取
   * ---------------------------------------------------------------------
   * 不依赖站点的 hash 类名（title___dyuYQ 这类每次打包都会变），
   * 而是把 DOM 拍平成带换行的纯文本，输入框替换成 [[n]] 占位，
   * 再用「行首题号」切分 —— 对改版最不敏感。
   * ===================================================================== */

  /* #region PARSER */
  const BLOCK_TAGS = new Set([
    'DIV', 'P', 'LI', 'TR', 'TD', 'TH', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER',
    'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BR', 'UL', 'OL', 'TABLE', 'TBODY',
    'LABEL', 'BLOCKQUOTE', 'PRE', 'FORM', 'NAV', 'ASIDE', 'MAIN', 'FIGURE',
    'FIGCAPTION', 'DT', 'DD', 'DL', 'HR'
  ]);
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'CANVAS', 'IFRAME', 'HEAD']);

  let panelHost = null; // 自己的面板，不参与提取

  function flatten(root) {
    let text = '';
    const inputs = [];

    (function walk(node) {
      if (!node) return;

      if (node.nodeType === 3) {              // 文本节点
        text += node.nodeValue;
        return;
      }
      if (node.nodeType !== 1) return;        // 其它节点跳过

      const tag = node.tagName;
      if (SKIP_TAGS.has(tag)) return;
      if (panelHost && node === panelHost) return;
      if (node.getAttribute && node.getAttribute('data-itest-helper')) return;
      if (isHidden(node)) return;

      const isEditable = tag === 'INPUT' || tag === 'TEXTAREA' ||
        (node.isContentEditable && node.getAttribute('contenteditable') === 'true');
      if (isEditable) {
        // 单选/复选/按钮不是填空，别当占位符
        const itype = (node.getAttribute && node.getAttribute('type') || 'text').toLowerCase();
        if (tag === 'INPUT' && /^(radio|checkbox|hidden|button|submit|reset|file|image|range)$/.test(itype)) {
          return;
        }
        inputs.push(node);
        text += ` [[${inputs.length - 1}]] `;
        return;
      }

      const block = BLOCK_TAGS.has(tag);
      if (block) text += '\n';
      for (let i = 0; i < node.childNodes.length; i++) walk(node.childNodes[i]);
      if (block) text += '\n';
    })(root);

    return { text, inputs };
  }

  // 题号行：允许前面有输入框占位 [[n]] 或少量非单词字符（间隔号、括号、零宽字符等）
  const Q_START = /^(\[\[\d+\]\]\s*)?[^\w]{0,3}(?:Question\s*)?(\d{1,3})\s*[.、．:：)）](?!\d)\s*(.*)$/i;
  const OPTION = /^([A-D])\s*[.、．)）]?\s+(.+)$/;
  const SECTION = /^(Part\s+[IVX]+|Section\s+[A-Z]|Directions?\s*[:：]|【[^】]*】|第[一二三四五六七八九十]+部分)/i;
  // 作答页的导航 / 状态行。只在题干拼完之后从尾部剥掉，
  // 绝不在切分过程中丢弃行——那样会把题干本身也丢掉。
  const NOISE = /^(上一题|下一题|第一题|最后一题|返\s*回|结束训练|离开一下|答题卡|提交中|数据提交中|保存中|正在保存|保存成功|加载中|loading|\d{1,3}\s*\/\s*\d{1,3})[\s.．…·。]*$/i;
  const UI_HEADER = /^(iTEST|姓\s*名\s*[:：]?|学\s*号\s*[:：]?|\d+(?:\.\d+)?%|\d{6,14}|第[一二三四五六七八九十]+题.*)$/i;

  const CN_DIGIT = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10 };
  function cnToInt(s) {
    if (!s) return 0;
    if (s.length === 1) return CN_DIGIT[s] || 0;
    if (s[0] === '十') return 10 + (CN_DIGIT[s[1]] || 0);
    if (s[1] === '十') return (CN_DIGIT[s[0]] || 0) * 10 + (CN_DIGIT[s[2]] || 0);
    return 0;
  }

  function stripTrailingNoise(stem) {
    let s = stem;
    for (let i = 0; i < 6; i++) {
      const before = s;
      s = s.replace(/\s*(?:上一题|下一题|第一题|最后一题|答题卡|数据提交中|提交中|保存中|正在保存|保存成功|加载中|结束训练|离开一下)[\s.．…·。]*$/i, '').trim();
      if (s === before) break;
    }
    return s;
  }

  // 词库行：一串不带标点的英文小写单词
  function asWordBank(line) {
    if (!line || line.length > 240) return null;
    if (/[.,;:!?()[\]{}0-9]/.test(line)) return null;
    const toks = line.split(/\s+/).filter(Boolean);
    if (toks.length < 4 || toks.length > 40) return null;
    if (!toks.every(t => /^[A-Za-z][A-Za-z'\-]*$/.test(t))) return null;
    return toks;
  }

  // 带字母编号的词库行（十五选十）：支持单行一项 "A) adapting" 或一行多项 "A) adapting  E) extreme"
  function parseLetterBankLine(line) {
    if (!line || line.length > 260 || /\[\[\d+\]\]/.test(line)) return null;
    const single = line.match(/^([A-Z])\s*[)）.\.、．:：]\s*([A-Za-z][A-Za-z'\-]+(?:\s+[A-Za-z][A-Za-z'\-]+){0,3})$/);
    if (single) return [{ letter: single[1], word: single[2].trim() }];
    // 多列拼在同一行的情况
    const re = /(?:^|\s)([A-Z])\s*[)）.\.、．:：]\s*([A-Za-z][A-Za-z'\-]+(?:\s+[A-Za-z][A-Za-z'\-]+){0,2})(?=\s+[A-Z]\s*[)）.\.、．:：]|$)/g;
    const items = [];
    let covered = 0, m;
    while ((m = re.exec(line)) !== null) {
      items.push({ letter: m[1], word: m[2].trim() });
      covered += m[0].length;
    }
    if (items.length >= 2 && covered >= line.length - 4) return items;
    return null;
  }

  function isChromeLine(line, prevLine) {
    if (!line) return true;
    if (NOISE.test(line) || SECTION.test(line) || UI_HEADER.test(line)) return true;
    if (prevLine && /^姓\s*名\s*[:：]?$/i.test(prevLine) && /^[\u4e00-\u9fa5]{2,5}$/.test(line)) return true;
    return false;
  }

  // 篇章选词填空（十五选十 / 完形内嵌多个输入框）
  function parsePassageCloze(lines, inputs, letterBank, directions, sectionLabel) {
    // 找正文里包含 [[n]] 的第一行与最后一行（跳过顶部导航/词库之前的多余输入框）
    let firstIdx = -1, lastIdx = -1;
    const remHasBlanks = from => {
      let c = 0;
      for (let j = from + 1; j < lines.length; j++) if (/\[\[\d+\]\]/.test(lines[j])) c++;
      return c >= 2;
    };
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i];
      if ((SECTION.test(ln) || parseLetterBankLine(ln) || asWordBank(ln) || /^Directions?\s*[:：]?/i.test(ln)) && remHasBlanks(i)) {
        firstIdx = -1;
        lastIdx = -1;
        continue;
      }
      if (/\[\[\d+\]\]/.test(ln)) {
        if (firstIdx < 0) firstIdx = i;
        lastIdx = i;
      }
    }
    if (firstIdx < 0) return [];

    // 往前多收几行正文（文章开头段落可能没有空格）
    let startIdx = firstIdx;
    for (let i = firstIdx - 1; i >= 0; i--) {
      const ln = lines[i];
      if (SECTION.test(ln) || parseLetterBankLine(ln) || asWordBank(ln)) break;
      if (isChromeLine(ln, lines[i - 1])) break;
      if (/^Directions?\s*[:：]?/i.test(ln) || /You are required to|select one word|word bank/i.test(ln)) break;
      startIdx = i;
    }
    // 往后多收紧跟的尾段（到导航噪音行停止）
    let endIdx = lastIdx;
    for (let i = lastIdx + 1; i < lines.length; i++) {
      const ln = lines[i];
      if (isChromeLine(ln, lines[i - 1]) || SECTION.test(ln)) break;
      endIdx = i;
    }

    const pLines = [];
    for (let i = startIdx; i <= endIdx; i++) {
      const ln = lines[i];
      if (NOISE.test(ln) || SECTION.test(ln)) continue;
      if (parseLetterBankLine(ln)) continue;
      pLines.push(ln);
    }

    const raw = pLines.join('\n');
    const idxs = [];
    const seenIdx = new Set();
    raw.replace(/\[\[(\d+)\]\]/g, (_, d) => {
      const idx = parseInt(d, 10);
      if (!seenIdx.has(idx) && inputs[idx]) {
        seenIdx.add(idx);
        idxs.push(idx);
      }
      return '';
    });
    idxs.sort((a, b) => a - b);
    if (idxs.length < 2) return [];

    // 优先读取真实空号（支持四六级 26~35 等非 1 起始编号，并忽略正文之外的多余输入框）
    const found = idxs.map(idx => {
      const el = inputs[idx];
      let attr = '';
      try {
        attr = ((el.getAttribute && (el.getAttribute('placeholder') || el.getAttribute('aria-label'))) || '').trim();
      } catch (e) { /* ignore */ }
      const am = attr.match(/^\(?(\d{1,3})\)?$/);
      if (am) return { idx, n: parseInt(am[1], 10), where: 'attr' };

      const bm = raw.match(new RegExp('(?:^|\\s)(\\d{1,3})\\s*\\[\\[' + idx + '\\]\\]'));
      if (bm) return { idx, n: parseInt(bm[1], 10), where: 'before' };

      const aft = raw.match(new RegExp('\\[\\[' + idx + '\\]\\]\\s*(\\d{1,3})(?=$|[\\s.,;:!?)）])'));
      if (aft) return { idx, n: parseInt(aft[1], 10), where: 'after' };

      return { idx, n: 0, where: 'index' };
    });

    const consecutive = found.every((item, k) =>
      item.n >= 1 && (k === 0 || item.n === found[k - 1].n + 1)
    );
    const blanks = found.map((item, k) => (
      consecutive ? item : { idx: item.idx, n: k + 1, where: 'index' }
    ));

    let passage = raw;
    for (const b of blanks) {
      const mk = `___(${b.n})___`;
      if (b.where !== 'index') {
        passage = passage
          .replace(new RegExp(`(^|\\s)${b.n}\\s*\\[\\[${b.idx}\\]\\]`), `$1${mk}`)
          .replace(new RegExp(`\\[\\[${b.idx}\\]\\]\\s*${b.n}(?=$|[\\s.,;:!?)）])`), mk);
      }
      passage = passage.replace(new RegExp(`\\[\\[${b.idx}\\]\\]`, 'g'), mk);
    }
    // <div> 包裹的输入框会把句子拆成多行，重新拼顺
    passage = passage
      .replace(/[ \t]*\n[ \t]*(___\(\d+\)___)[ \t]*\n[ \t]*/g, ' $1 ')
      .replace(/([^.!?。！？:：\n])[ \t]*\n[ \t]*(___\(\d+\)___)/g, '$1 $2')
      .replace(/(___\(\d+\)___)[ \t]*\n[ \t]*([a-z,;:.!?)）])/g, '$1 $2');
    passage = stripTrailingNoise(passage).trim();

    // 确认文章里确实包含至少 2 个空位
    const hitCount = (passage.match(/___\(\d+\)___/g) || []).length;
    if (hitCount < 2) return [];

    const hasLetterBank = letterBank.length >= 4;
    const letterMode = hasLetterBank && (/letter|字母/i.test(directions) || !/change.*form|词形|write.*word/i.test(directions));
    const bankArr = hasLetterBank ? letterBank.map(x => `${x.letter}) ${x.word}`) : [];
    const flatPassage = passage.replace(/\s+/g, ' ').trim();

    const out = [];
    for (const b of blanks) {
      const marker = `___(${b.n})___`;
      const pos = flatPassage.indexOf(marker);
      let snippet = '';
      if (pos >= 0) {
        // 取所在句子（前后句号/问号/感叹号之间），太长就截左右各 80 字
        let s = flatPassage.lastIndexOf('.', pos);
        s = Math.max(s, flatPassage.lastIndexOf('?', pos), flatPassage.lastIndexOf('!', pos));
        s = s >= 0 ? s + 1 : 0;
        let e = flatPassage.indexOf('.', pos + marker.length);
        const eq = flatPassage.indexOf('?', pos + marker.length);
        const ex = flatPassage.indexOf('!', pos + marker.length);
        [eq, ex].forEach(x => { if (x >= 0 && (e < 0 || x < e)) e = x; });
        e = e >= 0 ? e + 1 : flatPassage.length;
        snippet = flatPassage.slice(s, e).trim();
        if (snippet.length > 200) {
          const cs = Math.max(0, pos - 75);
          const ce = Math.min(flatPassage.length, pos + marker.length + 75);
          snippet = (cs > 0 ? '…' : '') + flatPassage.slice(cs, ce).trim() + (ce < flatPassage.length ? '…' : '');
        }
      } else {
        snippet = `空 ${b.n}`;
      }

      out.push({
        n: b.n,
        stem: snippet,
        plain: `(${b.n}) ${snippet}`,
        options: [],
        bank: bankArr,
        section: sectionLabel,
        inputEls: [inputs[b.idx]],
        hint: '',
        type: hasLetterBank ? 'cloze' : 'fill',
        passage: passage.slice(0, 12000),
        letterMode,
        blankIndex: b.n,
      });
    }
    return out;
  }

  // 从题目之前的正文里提取阅读理解文章（避免把短题干或 Directions 误当文章）
  function extractPassage(preambleLines, qs) {
    if (!preambleLines.length) return '';
    const qStems = (qs || []).map(q => (q.plain || '').toLowerCase());
    const kept = [];
    for (const ln of preambleLines) {
      const low = ln.toLowerCase();
      // 跳过已经出现在题干里的行（单题无题号模式会落在 preamble 里）
      if (low.length >= 20 && qStems.some(st => st.includes(low.slice(0, 40)))) continue;
      kept.push(ln);
    }
    const text = kept.join('\n').trim();
    const words = text.match(/[A-Za-z]{2,}/g) || [];
    if (text.length < 220 || words.length < 35) return '';
    return text.slice(0, 12000);
  }

  function parseQuestions() {
    const root = document.body;
    if (!root) return { questions: [], inputs: [] };

    const flat = flatten(root);
    const inputs = flat.inputs;

    const lines = flat.text
      .split('\n')
      .map(s => s.replace(/[\u200b-\u200f\u202a-\u202e\ufeff]/g, '').replace(/[ \t\u00a0]+/g, ' ').trim())
      .filter(s => s.length > 0);

    const questions = [];
    let cur = null;
    let bank = [];
    let letterBank = [];
    const letterSeen = new Set();
    let directions = '';
    let inDirections = false;
    const preambleLines = [];
    let sectionLabel = '';
    let lastLabelN = 0;   // 页面上的「第三题」这类标签，用来兜底校正题号

    for (let li = 0; li < lines.length; li++) {
      const line = lines[li];
      const prevLine = li > 0 ? lines[li - 1] : '';

      // 「第三题」式的题号标签：记下来，供兜底编号使用
      const cnM = line.match(/^第([一二三四五六七八九十]+)题/);
      if (cnM) { lastLabelN = cnToInt(cnM[1]); continue; }

      // 章节标题：重置词库
      if (SECTION.test(line)) {
        const om = line.match(SECTION);
        sectionLabel = om ? om[0] : line;
        if (/^Directions?\s*[:：]/i.test(line)) {
          inDirections = true;
          cur = null;
          const rest = line.replace(/^Directions?\s*[:：]\s*/i, '').trim();
          if (rest) directions += (directions ? ' ' : '') + rest;
        } else {
          inDirections = false;
          bank = [];
          cur = null;
        }
        continue;
      }

      // 带字母的词库行（十五选十，出现在题目之前）
      if (!cur) {
        const lb = parseLetterBankLine(line);
        if (lb && !lb.some(x => letterSeen.has(x.letter))) {
          inDirections = false;
          lb.forEach(x => { letterSeen.add(x.letter); letterBank.push(x); });
          continue;
        }
      }

      // 词库行（出现在题目之前，不带字母）
      const wb = asWordBank(line);
      if (wb && !cur) { inDirections = false; bank = wb.slice(); continue; }

      const qm = line.match(Q_START);
      if (qm) {
        const n = parseInt(qm[2], 10);
        // 题号必须递增，避免把句中 "2020." 之类当成题号
        const prev = questions.length ? questions[questions.length - 1].n : 0;
        if (n >= 1 && n <= 200 && n > prev) {
          inDirections = false;
          cur = {
            n,
            stem: (qm[1] || '') + (qm[3] || ''),
            options: [],
            section: sectionLabel,
            bank: bank.slice(),
          };
          questions.push(cur);
          continue;
        }
      }

      if (!cur) {
        if (isChromeLine(line, prevLine)) continue;
        // Directions 正文（通常 1~2 行，含引导语）
        if (inDirections && directions.length < 600 &&
            (/you are required|blank|word bank|passage|following|choose the best|paragraph|statement|read the|answer|question|letter|write down/i.test(line) || directions.length === 0)) {
          directions += (directions ? ' ' : '') + line;
          if (/[.。]$/.test(line) && directions.length > 60) inDirections = false;
          continue;
        }
        inDirections = false;
        preambleLines.push(line);
        continue;
      }

      const om = line.match(OPTION);
      if (om && om[2].length < 200) {
        cur.options.push({ letter: om[1], text: om[2] });
        continue;
      }

      // 过长的行大概率是说明文字，不进题干
      if (cur.stem.length > 1200) continue;
      cur.stem += (cur.stem ? ' ' : '') + line;
    }

    // 收尾：提取输入框、词根提示、题型
    const out = [];
    for (const q of questions) {
      // 先按老办法把所有行都收进题干（保证能认出题），再统一清掉尾部粘上的导航文字
      const stem = stripTrailingNoise(q.stem.replace(/\s+/g, ' ').trim());
      if (!stem && q.options.length < 2) continue;

      q.inputEls = [];
      const re = /\[\[(\d+)\]\]/g;
      let mm;
      while ((mm = re.exec(stem)) !== null) {
        const el = inputs[parseInt(mm[1], 10)];
        if (el) q.inputEls.push(el);
      }

      // 括号词根：(joy)  / （joy）
      const hintM = stem.match(/[（(]\s*([A-Za-z][A-Za-z'\- ]{0,30}?)\s*[)）]\s*$/);
      q.hint = hintM ? hintM[1].trim() : '';

      // 纯题干（去掉占位符和词根括号）
      q.plain = stem
        .replace(/\[\[\d+\]\]/g, '______')
        .replace(/[（(]\s*[A-Za-z][A-Za-z'\- ]{0,30}?\s*[)）]\s*$/, '')
        .replace(/\s+([,.;:!?])/g, '$1')
        .replace(/\s+/g, ' ')
        .trim();
      if (!q.plain && q.options.length >= 2) q.plain = q.n + '.';

      // 干扰项过滤：选项文字若与题干重复度过高，视为误抓
      if (q.options.length >= 2 && q.options.length <= 8) {
        q.type = 'mcq';
      } else if (q.inputEls.length > 0 && q.bank.length >= 4) {
        q.type = 'bank';
      } else if (q.inputEls.length > 0 && q.hint) {
        q.type = 'form';
      } else if (q.inputEls.length > 0) {
        q.type = 'fill';
      } else {
        q.type = 'unknown';
      }

      // 全空既无输入框也无选项 —— 不是真题目
      if (q.type === 'unknown') continue;

      out.push(q);
    }

    // 篇章选词填空（十五选十）：有带字母词库 + 多个内嵌输入框，按全文空位解析
    if (letterBank.length >= 4 && inputs.length >= 2 && out.length < inputs.length) {
      const cl = parsePassageCloze(lines, inputs, letterBank, directions, sectionLabel);
      if (cl.length) return { questions: cl, inputs };
    }

    // 给阅读理解题挂上文章正文；识别长篇阅读「段落信息匹配」
    if (out.length) {
      const passage = extractPassage(preambleLines, out);
      if (passage) {
        const labelLines = (passage.match(/^(?:\[[A-O]\]|[A-O][.)）])\s+\S/gm) || []).length;
        const dirMatch = /identify the paragraph|which paragraph|information\s+is\s+derived|段落/i.test(directions);
        const isMatch = out.length >= 3 &&
          out.every(q => q.inputEls.length === 1 && !q.options.length && !q.hint) &&
          (dirMatch || labelLines >= 3);
        out.forEach(q => {
          q.passage = passage;
          if (isMatch) { q.type = 'match'; q.letterMode = true; }
        });
      }
      return { questions: out, inputs };
    }

    // 兜底一：篇章内嵌多空但无字母词库（如完形/短文填空）
    if (inputs.length >= 2) {
      const cl = parsePassageCloze(lines, inputs, letterBank, directions, sectionLabel);
      if (cl.length >= 2) return { questions: cl, inputs };
    }

    // 兜底二：题号切分失败但有填空框 —— 按输入框锚定
    if (inputs.length) {
      const fb = fallbackByInputs(inputs, lastLabelN);
      if (fb.length) {
        const passage = extractPassage(preambleLines, fb);
        if (passage) fb.forEach(q => { q.passage = passage; });
        return { questions: fb, inputs };
      }
    }

    // 兜底三：选择题没有文本框，题号也常常是伪元素渲染的 —— 按单选框锚定
    const rb = fallbackByRadios();
    if (rb.length) {
      const passage = extractPassage(preambleLines, rb);
      if (passage) rb.forEach(q => { q.passage = passage; });
      return { questions: rb, inputs };
    }

    return { questions: out, inputs };
  }

  // 选择题：按 radio 分组，题干 = 容器文本去掉各选项文字
  function fallbackByRadios() {
    let radios;
    try {
      radios = [...document.querySelectorAll('input[type=radio]')]
        .filter(r => r.isConnected && !isHidden(r));
    } catch (e) { return []; }
    if (!radios.length) return [];

    // 分组：优先用 name，没有 name 就按最近的同时含多个 radio 的祖先
    const anon = new WeakMap();
    let anonSeq = 0;
    const groups = new Map();

    for (const r of radios) {
      let key = r.name;
      if (!key) {
        let p = r.parentElement, host = null;
        for (let d = 0; d < 6 && p; d++, p = p.parentElement) {
          const n = p.querySelectorAll ? p.querySelectorAll('input[type=radio]').length : 0;
          if (n > 1) { host = p; break; }
        }
        if (host) {
          if (!anon.has(host)) anon.set(host, 'anon' + (++anonSeq));
          key = anon.get(host);
        } else {
          key = 'solo' + (++anonSeq);
        }
      }
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(r);
    }

    const out = [];
    for (const list of groups.values()) {
      if (list.length < 2) continue;

      // 选项文字：优先取 label，其次取父元素
      const opts = [];
      for (const r of list) {
        let box = (r.closest && r.closest('label')) || r.parentElement;
        let t = ((box && box.textContent) || '').replace(/\s+/g, ' ').trim();
        const m = t.match(/^([A-D])\s*[.、．)）:：]?\s*(.*)$/i);
        const letter = (m ? m[1] : String.fromCharCode(65 + opts.length)).toUpperCase();
        const text = (m ? m[2] : t).trim();
        if (!text) continue;
        opts.push({ letter, text, raw: t, el: box, radio: r });
      }
      if (opts.length < 2) continue;

      // 题干容器：能包住本组所有 radio、且文本长度合适的最小祖先
      let container = list[0].parentElement;
      let stemText = '';
      for (let d = 0; d < 7 && container; d++, container = container.parentElement) {
        const holdsAll = list.every(r => container.contains && container.contains(r));
        const t = ((container.textContent) || '').replace(/\s+/g, ' ').trim();
        if (holdsAll && t.length >= 25) {
          if (t.length <= 700) { stemText = t; break; }
          if (!stemText) stemText = t.slice(0, 700);
        }
      }
      if (!stemText) continue;

      // 去掉整段选项（含 A/B/C/D 前缀），剩下的就是题干
      let stem = stemText;
      for (const o of opts) {
        if (o.raw) stem = stem.split(o.raw).join(' ');
      }
      stem = stem.replace(/\s+/g, ' ').trim();
      // 清掉可能残留的 "A." "B)" 之类
      stem = stem.replace(/\b[A-D]\s*[.、．)）]\s*/g, ' ');
      stem = stem.replace(/\s+/g, ' ').trim();
      // 容器过大时会把 Directions 也带进来，切掉
      stem = stem.replace(/^.*?Directions?\s*[:：][\s\S]*?[.．]\s*/i, '');
      stem = stripTrailingNoise(stem).trim();
      const numOnly = stem.match(/^(\d{1,3})\s*[.、．)）:：]?$/);
      const n = numOnly ? parseInt(numOnly[1], 10) : (out.length + 1);
      if (!stem) stem = n + '.';

      out.push({
        n,
        stem,
        plain: stem,
        options: opts.map(o => ({ letter: o.letter, text: o.text, el: o.el, radio: o.radio })),
        bank: [],
        section: '',
        inputEls: [],
        hint: '',
        type: 'mcq',
      });
    }

    return out;
  }

  function fallbackByInputs(inputs, labelN) {
    const out = [];
    const used = new Set();

    for (const el of inputs) {
      if (!el || !el.isConnected || used.has(el)) continue;

      let box = el.parentElement;
      let picked = null;
      for (let d = 0; d < 5 && box; d++, box = box.parentElement) {
        const t = (box.textContent || '').replace(/\s+/g, ' ').trim();
        if (t.length >= 20 && t.length <= 2000) { picked = { box, t }; break; }
      }
      if (!picked) continue;

      const stem = (function () {
        try {
          return flatten(picked.box).text
            .replace(/\[\[\d+\]\]/g, '______')
            .split('\n').map(s => s.replace(/\s+/g, ' ').trim()).filter(Boolean).join(' ');
        } catch (e) { return picked.t; }
      })();
      const inner = [...(picked.box.querySelectorAll ? picked.box.querySelectorAll('input,textarea') : [])]
        .filter(x => !used.has(x));
      if (!inner.length) inner.push(el);
      inner.forEach(x => used.add(x));

      const hintM = stem.match(/[（(]\s*([A-Za-z][A-Za-z'\- ]{0,30}?)\s*[)）]\s*$/);
      const nM = stem.match(Q_START);

      out.push({
        n: nM ? parseInt(nM[2], 10) : (labelN || out.length + 1),
        stem,
        options: [],
        bank: [],
        section: '',
        inputEls: inner,
        hint: hintM ? hintM[1].trim() : '',
        plain: stem
          .replace(/[（(]\s*[A-Za-z][A-Za-z'\- ]{0,30}?\s*[)）]\s*$/, '')
          .replace(/\s+/g, ' ')
          .trim(),
        type: hintM ? 'form' : 'fill',
      });
    }

    return out;
  }
  // 成绩报告页：从「N. 题干 … 答案: xxx」里抽出参考答案
  function harvestFromReport() {
    const text = (document.body && document.body.innerText) || '';
    if (!text || text.indexOf('答案') < 0) return [];
    const norm = text.replace(/\r/g, '');
    const re = /(\d{1,3})\s*[.、．]\s*([\s\S]{10,600}?)\n\s*答\s*案\s*[:：]\s*([^\n]{1,40})/g;
    const found = [];
    let m;
    while ((m = re.exec(norm)) !== null) {
      const n = parseInt(m[1], 10);
      const stem = m[2].replace(/\s+/g, ' ').trim();
      const answer = m[3].replace(/\s+/g, ' ').trim();
      if (!stem || !answer) continue;
      if (answer.length > 40) continue;
      found.push({ n, stem, answer });
    }
    return found;
  }
  /* #endregion PARSER */

  /* =====================================================================
   * 3. 大模型作答
   * ===================================================================== */

  /* #region SOLVER */
  const SYS_PROMPT = [
    '你是一名英语测评（CET / iTEST）解题引擎。用户会给你从试卷上提取的题目 JSON，阅读类题型会在顶部附带【阅读文章】和【词库】。',
    '题型说明：',
    '1) form = 单词填空：括号里给出词根，需填入正确词形（时态、单复数、词性、比较级、派生等），只填一个词。',
    '2) bank = 选词填空：从 wordBank 中选词填入，必要时改变词形，同一个词最多用一次。',
    '3) fill = 无提示填空：根据句意或文章上下文填最合适的词。',
    '4) mcq = 选择题（词汇或阅读理解）：只回选项字母 A/B/C/D。',
    '5) cloze = 篇章选词填空（十五选十）：文章中有 ___(1)___、___(2)___ 等空位，词库带字母编号（如 A) adapting）。请通读全文综合判断，每个词最多用一次。若 letterMode 为 true，a 字段只填单个大写字母（如 "C"），note 里写对应英文词和简短依据（如 "crawling；动名词"）；否则填词。',
    '6) match = 段落信息匹配：文章各段带有字母编号（如 A / [A]），为每条陈述找所在段落，a 字段只填单个大写字母（如 "E"）。',
    '要求：如有【阅读文章】，必须严格依据文章作答；结合完整句意和语法搭配判断，不要臆造；必须每题都给答案。',
    '只输出 JSON，不要 markdown 代码块，不要任何解释文字。',
    '输出格式：{"answers":[{"id":0,"a":"joyful","note":"形容词"}]}',
    'note 用不超过 14 个字的简短说明。'
  ].join('\n');

  function httpPost(url, headers, body) {
    return new Promise((resolve, reject) => {
      const req = {
        method: 'POST',
        url,
        headers,
        data: body,
        timeout: 120000,
      };
      if (typeof GM_xmlhttpRequest === 'function') {
        req.onload = r => resolve({ status: r.status, text: r.responseText });
        req.onerror = () => reject(new Error('网络请求失败（检查网络或 @connect 权限）'));
        req.ontimeout = () => reject(new Error('请求超时'));
        GM_xmlhttpRequest(req);
      } else {
        fetch(url, { method: 'POST', headers, body })
          .then(async r => resolve({ status: r.status, text: await r.text() }))
          .catch(reject);
      }
    });
  }

  function buildPayload(batch, omitSharedBank) {
    return batch.map((q, i) => {
      // 用批次内序号做 id：题号可能重复或缺失，不能拿来当主键
      const item = { id: i, type: q.type, stem: q.plain };
      if (q.blankIndex) item.blank = q.blankIndex;
      if (q.letterMode) item.letterMode = true;
      if (q.hint) item.hint = q.hint;
      if (!omitSharedBank && q.bank && q.bank.length) item.wordBank = q.bank;
      if (q.options && q.options.length) {
        item.options = q.options.map(o => `${o.letter}. ${o.text}`);
      }
      return item;
    });
  }

  async function askLLM(batch) {
    const base = (cfg.apiBase || '').replace(/\/+$/, '');
    if (!base) throw new Error('未配置 API 地址');
    if (!cfg.apiKey) throw new Error('未配置 API Key');

    // 阅读文章 / 篇章词库只在消息顶部放一次，避免每道题重复携带浪费 token
    const sharedPassage = batch.find(q => q.passage)?.passage || '';
    const sharedBank = (batch.length > 1 && batch[0].bank && batch[0].bank.length &&
      batch.every(q => q.bank && q.bank.length === batch[0].bank.length && q.bank[0] === batch[0].bank[0]))
      ? batch[0].bank : null;

    const parts = [];
    if (sharedBank) parts.push('【词库】\n' + sharedBank.join('\n'));
    if (sharedPassage) parts.push('【阅读文章】\n' + sharedPassage);
    parts.push('题目：\n' + JSON.stringify(buildPayload(batch, !!sharedBank), null, 0));

    const body = JSON.stringify({
      model: cfg.model || 'deepseek-chat',
      temperature: 0,
      max_tokens: 2048,
      messages: [
        { role: 'system', content: SYS_PROMPT },
        { role: 'user', content: parts.join('\n\n') },
      ],
    });

    const res = await httpPost(base + '/chat/completions', {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + cfg.apiKey,
    }, body);

    if (res.status < 200 || res.status >= 300) {
      throw new Error(`API ${res.status}: ${String(res.text).slice(0, 260)}`);
    }

    let data;
    try { data = JSON.parse(res.text); } catch (e) { throw new Error('API 返回非 JSON'); }
    const content = (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';

    // 去掉可能的 ```json 包裹
    const cleaned = String(content).replace(/^\s*```(?:json)?/i, '').replace(/```\s*$/, '').trim();
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start < 0 || end < 0) throw new Error('模型未返回 JSON：' + cleaned.slice(0, 160));

    const parsed = JSON.parse(cleaned.slice(start, end + 1));
    const arr = Array.isArray(parsed) ? parsed : (parsed.answers || parsed.results || []);
    if (!Array.isArray(arr)) throw new Error('模型返回格式不符');
    return arr;
  }

  async function solveAll(list, onProgress) {
    // 篇章选词 / 段落匹配需要全文统筹（不能重复选词），整屏合并为一批
    const holistic = list.some(q => q.type === 'cloze' || q.type === 'match');
    const CHUNK = holistic ? Math.max(20, list.length) : 10;
    const answers = new Map();
    for (let i = 0; i < list.length; i += CHUNK) {
      const batch = list.slice(i, i + CHUNK);
      if (onProgress) onProgress(i, list.length);
      const res = await askLLM(batch);
      for (const r of res) {
        const id = Number(r.id !== undefined ? r.id : r.n);
        const a = String(r.a !== undefined ? r.a : (r.answer || '')).trim();
        if (!Number.isNaN(id) && id >= 0 && id < batch.length && a) {
          answers.set(i + id, { a, note: r.note || '' });
        }
      }
      if (onProgress) onProgress(Math.min(i + CHUNK, list.length), list.length);
    }
    return answers;
  }
  /* #endregion SOLVER */

  /* =====================================================================
   * 3b. 听力：追踪音频播放 → 转写 → 连选项一起交给大模型
   * ---------------------------------------------------------------------
   * CET 式听力只有选项，题干在录音里念，所以必须先有转写。
   *
   * 选段逻辑（v2.1）：不再按「文件体积 + 游标」去猜第几段，而是记录每段音频
   * 「什么时候开始播放」。换屏之后播放的音频就是本屏的音频；正文 / 提问分成
   * 多段的，按播放顺序全部拼起来一起交给模型。
   * ===================================================================== */

  const ASR_PROMPT = [
    '你是英语听力（CET / iTEST）答题专家。你会收到：',
    '1) 一段或多段录音的机器转写。多段时按播放顺序标为【音频1】【音频2】…，正文和提问可能分在不同段里；',
    '   转写由语音识别生成，可能有同音词、漏词、断句错误，请结合上下文理解，不要被个别错字带偏；',
    '2) 页面上若干道只有选项、没有题干的选择题（题干在录音里念），题号 n 与录音里的 "Question n" 对应。',
    '作答步骤：先在转写中找出每道题的提问（常见形式："Question 3. What does the woman suggest?"、',
    '"Questions 1 and 2 are based on the conversation you have just heard."）；再根据录音内容选出最符合的选项。',
    '如果转写里没有念出提问，就按选项内容到录音中定位信息作答（各题信息一般按录音先后顺序出现）。',
    '选项字母 A/B/C/D 对应页面上的顺序。',
    '只输出 JSON，不要解释：{"answers":[{"n":1,"q":"听到的提问原文（英文，没有就留空）","a":"B","note":"≤10字依据"}]}',
  ].join('\n');

  const MEDIA_EXT = /\.(mp3|m4a|aac|wav|ogg|oga|opus|flac|mp4|webm)(\?|#|$)/i;
  const SCREEN_GRACE = 2500;   // 音频比页面换题早一点点开始播放，也算本屏
  const MAX_SEGS = 8;          // 一屏最多拼几段音频（一屏可能有好几篇对话 / 新闻）

  // 捕获到的所有音频：{ url, seen, plays: [时间戳...], how, dur, size }
  const audioLog = [];

  function isJunkUrl(url) {
    if (!url || typeof url !== 'string') return true;
    if (url === location.href) return true;                     // 空 src 会解析成当前页
    if (/^(javascript|about):/i.test(url)) return true;
    if (/\.(js|css|png|jpe?g|gif|svg|webp|woff2?|ttf|ico|json|html?)(\?|#|$)/i.test(url)) return true;
    return false;
  }

  function lastPlay(e) { return e.plays.length ? e.plays[e.plays.length - 1] : 0; }

  function noteAudio(url, how, extra) {
    if (isJunkUrl(url)) return null;
    const now = Date.now();
    const seenAt = (extra && extra.seen && isFinite(extra.seen)) ? extra.seen : now;
    let e = audioLog.find(x => x.url === url);
    if (!e) {
      e = { url, seen: seenAt, plays: [], how, dur: 0, size: 0 };
      audioLog.push(e);
      if (audioLog.length > 300) audioLog.shift();
    } else if (extra && extra.seen && isFinite(extra.seen) && extra.seen < e.seen) {
      e.seen = extra.seen;
    }
    if (extra) {
      if (extra.dur && isFinite(extra.dur)) e.dur = extra.dur;
      if (extra.size) e.size = extra.size;
    }
    if (how === 'play') {
      // play() 钩子和 play 事件会各来一次，800ms 内算同一次播放
      if (now - lastPlay(e) > 800) {
        e.plays.push(now);
        if (e.plays.length > 20) e.plays.shift();
        e.how = 'play';
        try { onAudioPlayed(e); } catch (err) { /* ignore */ }
      }
    }
    return e;
  }

  // 注意先取 src 再取 currentSrc：元素复用时刚改了 src，currentSrc 还是上一段
  function mediaUrlOf(m) {
    try {
      if (m.src) return m.src;
      if (m.currentSrc) return m.currentSrc;
      const s = m.querySelector && m.querySelector('source[src]');
      return s ? s.src : '';
    } catch (e) { return ''; }
  }

  function installAudioTracker() {
    if (installAudioTracker.done) return;
    installAudioTracker.done = true;

    // 1) 媒体事件不冒泡，但在 document 的捕获阶段能收到所有挂在 DOM 上的 audio / video
    const onMediaEvt = ev => {
      const m = ev.target;
      if (!m || !/^(AUDIO|VIDEO)$/.test(m.tagName || '')) return;
      noteAudio(mediaUrlOf(m), ev.type === 'play' ? 'play' : 'load', { dur: m.duration });
    };
    ['play', 'loadedmetadata'].forEach(t => document.addEventListener(t, onMediaEvt, true));

    // 2) 钩住 HTMLMediaElement.prototype.play：没挂到 DOM 上的 new Audio() 也能抓到
    try {
      const W = (typeof unsafeWindow !== 'undefined' && unsafeWindow) || window;
      const proto = W.HTMLMediaElement && W.HTMLMediaElement.prototype;
      if (proto && !proto.__itestHelperHooked) {
        const orig = proto.play;
        const hooked = function () {
          try { noteAudio(mediaUrlOf(this), 'play', { dur: this.duration }); } catch (e) { /* ignore */ }
          return orig.apply(this, arguments);
        };
        proto.play = typeof exportFunction === 'function' ? exportFunction(hooked, W) : hooked;
        proto.__itestHelperHooked = true;
      }
    } catch (e) { /* ignore */ }

    // 3) 网络层：媒体文件下载完成也记一笔（只算「已加载」，不算播放）
    const onEntry = e => {
      const n = e.name || '';
      if (MEDIA_EXT.test(n) || e.initiatorType === 'audio' || e.initiatorType === 'video') {
        const origin = (typeof performance !== 'undefined' && performance.timeOrigin) ? performance.timeOrigin : 0;
        const seenAt = (origin && typeof e.startTime === 'number' && isFinite(e.startTime))
          ? Math.round(origin + e.startTime) : undefined;
        noteAudio(n, 'net', { size: e.decodedBodySize || e.transferSize || 0, seen: seenAt });
      }
    };
    // 默认缓冲只有 250 条，SPA 跑久了会满，满了以后新音频就再也看不到了
    try { if (performance.setResourceTimingBufferSize) performance.setResourceTimingBufferSize(5000); } catch (e) { /* ignore */ }
    try { performance.getEntriesByType('resource').forEach(onEntry); } catch (e) { /* ignore */ }
    try { new PerformanceObserver(l => l.getEntries().forEach(onEntry)).observe({ entryTypes: ['resource'] }); } catch (e) { /* ignore */ }

    // 4) 脚本启动前就已经在播的元素
    try {
      for (const m of document.querySelectorAll('audio, video')) {
        const u = mediaUrlOf(m);
        noteAudio(u, 'load', { dur: m.duration });
        if (!m.paused) noteAudio(u, 'play', { dur: m.duration });
      }
    } catch (e) { /* ignore */ }
  }

  // 换屏时记一下时间：本屏的音频 = 这之后（含少量提前量）开始播放的音频
  function markScreen(sig) {
    if (!sig || sig === state.screenSig) return;
    state.prevScreenAudio = (state.screenAudio || []).slice();
    state.screenAudio = [];
    state.screenSig = sig;
    state.screenAt = Date.now();
  }

  // 本屏该用哪几段音频（按播放顺序）
  function screenSegments() {
    const sig = state.screenSig;
    if (state.audioOverride && state.audioOverride.sig === sig && state.audioOverride.urls.length) {
      return { urls: state.audioOverride.urls.slice(), how: 'manual' };
    }

    const from = state.screenAt - SCREEN_GRACE;
    const prev = new Set(state.prevScreenAudio || []);

    // ① 换屏后真正播放过的
    const hits = [];
    for (const e of audioLog) {
      const ps = e.plays.filter(t => t >= from);
      if (!ps.length) continue;
      // 上一屏用过的音频，只有换屏之后又重新播放才算本屏
      if (prev.has(e.url) && !ps.some(t => t >= state.screenAt)) continue;
      hits.push({ url: e.url, t: ps[0] });
    }
    hits.sort((a, b) => a.t - b.t);
    if (hits.length) return { urls: hits.map(h => h.url).slice(-MAX_SEGS), how: 'played' };

    // ② 页面上正在播 / 播过一部分的元素
    try {
      const live = [...document.querySelectorAll('audio, video')]
        .filter(m => !m.paused || m.currentTime > 0.5)
        .map(mediaUrlOf)
        .filter(u => !isJunkUrl(u) && !prev.has(u));
      if (live.length) return { urls: [...new Set(live)].slice(-MAX_SEGS), how: 'element' };
    } catch (e) { /* ignore */ }

    // ③ 换屏后才加载的媒体文件（有的站点用 Web Audio 播放，不会触发 play）
    const loaded = audioLog.filter(e => e.seen >= state.screenAt - 500 && !prev.has(e.url)).sort((a, b) => a.seen - b.seen);
    if (loaded.length) return { urls: loaded.map(e => e.url).slice(-MAX_SEGS), how: 'loaded' };

    return { urls: [], how: 'none' };
  }

  // 手动点「AI 作答」但本屏还没检测到音频时，退而求其次：最近播放 / 最近加载的那段
  function fallbackSegments() {
    const played = audioLog.filter(e => e.plays.length).sort((a, b) => lastPlay(b) - lastPlay(a));
    if (played.length) return [played[0].url];
    const seen = audioLog.slice().sort((a, b) => b.seen - a.seen);
    return seen.length ? [seen[0].url] : [];
  }

  // 听力屏有音频开始播放 → 稍等一下自动转写作答；
  // 已经答过、又来了新的一段（比如正文播完开始念题目），带上新段重算
  function onAudioPlayed(e) {
    if (!ui || !cfg.asrKey) return;
    clearTimeout(state.audioTimer);
    state.audioTimer = setTimeout(function tick() {
      if (!cfg.autoSolve) return;
      if (!state.current.length || !state.current.every(isListeningQ)) return;
      if (!e.plays.some(t => t >= state.screenAt - SCREEN_GRACE)) return;    // 已经换屏了
      if (state.audioOverride && state.audioOverride.sig === state.screenSig) return; // 手动选了段，别动
      if (state.busy) { state.audioTimer = setTimeout(tick, 1500); return; }
      const used = state.screenAudio || [];
      const answered = state.current.every(q => state.answers.has(stemKey(q)));
      if (answered && used.includes(e.url)) return;
      doSolveListening(false, answered);
    }, 1200);
  }

  function gmRequest(opts) {
    return new Promise((resolve, reject) => {
      if (typeof GM_xmlhttpRequest !== 'function') return reject(new Error('缺少 GM_xmlhttpRequest'));
      GM_xmlhttpRequest(Object.assign({ timeout: 180000 }, opts, {
        onload: r => resolve(r),
        onerror: () => reject(new Error('网络请求失败')),
        ontimeout: () => reject(new Error('请求超时')),
      }));
    });
  }

  function audioMime(url) {
    if (/\.wav(\?|$)/i.test(url)) return { type: 'audio/wav', ext: 'wav' };
    if (/\.m4a(\?|$)/i.test(url)) return { type: 'audio/mp4', ext: 'm4a' };
    if (/\.(aac)(\?|$)/i.test(url)) return { type: 'audio/aac', ext: 'aac' };
    if (/\.(ogg|oga|opus)(\?|$)/i.test(url)) return { type: 'audio/ogg', ext: 'ogg' };
    if (/\.webm(\?|$)/i.test(url)) return { type: 'audio/webm', ext: 'webm' };
    return { type: 'audio/mpeg', ext: 'mp3' };
  }

  // SenseVoice 有时会带 <|en|><|NEUTRAL|> 之类的标签和表情符号，清掉免得干扰模型
  function cleanAsrText(s) {
    return String(s || '')
      .replace(/<\|[^|>]*\|>/g, ' ')
      .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, ' ')
      .replace(/[ \t]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .trim();
  }

  async function transcribeAudio(url) {
    if (!cfg.asrKey) throw new Error('未配置语音转写 Key（设置里填 SiliconFlow Key）');

    let body;
    if (/^blob:/i.test(url)) {
      // blob: 地址 GM_xmlhttpRequest 处理不了，得在页面里 fetch
      let r;
      try { r = await fetch(url); } catch (e) {
        throw new Error('blob 音频读取失败（可能是 MediaSource 流，无法直接下载）');
      }
      body = await r.arrayBuffer();
    } else if (/^data:/i.test(url)) {
      const b64 = url.split(',')[1] || '';
      const byteStr = atob(b64);
      const arr = new Uint8Array(byteStr.length);
      for (let i = 0; i < byteStr.length; i++) arr[i] = byteStr.charCodeAt(i);
      body = arr.buffer;
    } else {
      const bin = await gmRequest({ method: 'GET', url, responseType: 'arraybuffer', headers: { Referer: location.href } });
      if (bin.status < 200 || bin.status >= 300) throw new Error(`音频下载失败 ${bin.status}（可能需要登录态或已过期）`);
      body = bin.response;
    }
    if (!body || body.byteLength < 1000) throw new Error('音频内容为空或过小');

    // 按文件头判断真实格式，别信 URL 后缀
    const head = new Uint8Array(body, 0, Math.min(16, body.byteLength));
    const hex = Array.from(head).map(b => b.toString(16).padStart(2, '0')).join('');
    let mime = audioMime(url);
    if (hex.startsWith('494433') || /^ff[ef][0-9a-f]/.test(hex)) {
      mime = { type: 'audio/mpeg', ext: 'mp3' };
    } else if (hex.indexOf('66747970') >= 0) {
      mime = { type: 'audio/mp4', ext: 'm4a' };
    } else if (hex.startsWith('52494646')) {
      mime = { type: 'audio/wav', ext: 'wav' };
    } else if (hex.startsWith('4f676753')) {
      mime = { type: 'audio/ogg', ext: 'ogg' };
    } else if (hex.startsWith('1a45dfa3')) {
      mime = { type: 'audio/webm', ext: 'webm' };
    } else if (hex.startsWith('664c6143')) {
      mime = { type: 'audio/flac', ext: 'flac' };
    } else {
      const sniff = new TextDecoder().decode(new Uint8Array(body, 0, Math.min(240, body.byteLength))).trim().toLowerCase();
      if (sniff.startsWith('#extm3u')) {
        state.lastAsrDebug = { url, bytes: body.byteLength, head: sniff.slice(0, 80) };
        throw new Error('音频是 HLS 播放列表（.m3u8），需要拼接分片，暂未支持');
      }
      if (sniff.startsWith('<') || sniff.startsWith('{') || sniff.startsWith('[')) {
        state.lastAsrDebug = { url, bytes: body.byteLength, head: sniff.slice(0, 120) };
        throw new Error('下载到的不是音频（可能是登录页/错误页）');
      }
    }
    state.lastAsrDebug = { url, bytes: body.byteLength, mime: mime.type, head: hex.slice(0, 16) };

    const model = cfg.asrModel || DEFAULTS.asrModel;
    const fd = new FormData();
    fd.append('file', new Blob([body], { type: mime.type }), 'audio.' + mime.ext);
    fd.append('model', model);
    // Whisper 系（OpenAI / Groq 等）支持指定语言和提示词，英文听力准确率明显更高
    if (/whisper/i.test(model)) {
      fd.append('language', 'en');
      fd.append('temperature', '0');
      fd.append('prompt', 'English listening comprehension test (CET). Conversations, passages, news reports, and questions such as "Question 1. What does the man mean?"');
    }

    const t0 = Date.now();
    const res = await gmRequest({
      method: 'POST',
      url: cfg.asrBase.replace(/\/+$/, '') + '/audio/transcriptions',
      headers: { Authorization: 'Bearer ' + cfg.asrKey },
      data: fd,
    });
    if (res.status < 200 || res.status >= 300) {
      const detail = String(res.responseText || '').slice(0, 300);
      state.lastAsrDebug = Object.assign(state.lastAsrDebug || { url }, { status: res.status, detail });
      throw new Error(`转写接口 ${res.status}: ${detail}`);
    }
    let j;
    try { j = JSON.parse(res.responseText); } catch (e) { throw new Error('转写返回非 JSON'); }
    const text = cleanAsrText(j.text);
    state.lastAsrDebug = Object.assign(state.lastAsrDebug || { url }, { status: res.status, ms: Date.now() - t0, chars: text.length });
    return text;
  }

  // 同一个音频地址只转写一次（内容不会变），并发请求合并
  const asrInflight = new Map();
  function transcribeCached(url) {
    if (state.transcripts.has(url)) return Promise.resolve(state.transcripts.get(url));
    if (asrInflight.has(url)) return asrInflight.get(url);
    const p = transcribeAudio(url)
      .then(tx => { state.transcripts.set(url, tx); return tx; })
      .finally(() => asrInflight.delete(url));
    asrInflight.set(url, p);
    return p;
  }

  // 页面上只有选项、没有题干 → 听力模式
  function isListeningQ(q) {
    return q && q.type === 'mcq' && q.options.length >= 2 && (!q.plain || q.plain.replace(/[\d.、．\s]/g, '').length < 3);
  }

  // 取本屏音频并转写；allowGuess=false 时如果本屏还没有音频播放，返回 null（等播放后再来）
  async function transcribeForScreen(allowGuess) {
    let { urls, how } = screenSegments();
    if (!urls.length) {
      if (!allowGuess) return null;
      urls = fallbackSegments();
      how = 'guess';
      if (!urls.length) throw new Error('没检测到任何音频：先点页面上的播放 /「开始听力考试」');
    }

    setStatus(urls.length > 1 ? `下载并转写 ${urls.length} 段音频…` : '下载并转写音频…');
    const results = await Promise.allSettled(urls.map(transcribeCached));
    const parts = [];
    let lastErr = null;
    results.forEach((r, i) => {
      if (r.status === 'fulfilled' && r.value) parts.push({ url: urls[i], text: r.value });
      else if (r.status === 'rejected') { lastErr = r.reason; console.warn('[iTEST助手] 转写失败', urls[i], r.reason); }
    });
    if (!parts.length) {
      if (lastErr) throw lastErr;
      throw new Error('本屏音频转写结果为空');
    }

    state.screenAudio = parts.map(p => p.url);
    const text = parts.length === 1 ? parts[0].text
      : parts.map((p, i) => `【音频${i + 1}】\n${p.text}`).join('\n\n');
    return { text, parts, how, failed: urls.length - parts.length };
  }

  function listeningNum(q, i) {
    const m = (q && q.plain || '').match(/(\d{1,3})/);
    if (m) return Number(m[1]);
    if (q && q.n > 0) return Number(q.n);
    return i + 1;
  }

  function extractMcqLetter(raw) {
    const s = String(raw || '').toUpperCase();
    const m = s.match(/\b([A-D])\b/) || s.match(/([A-D])/);
    return m ? m[1] : '';
  }

  async function askListening(transcript, list) {
    const items = list.map((q, i) => ({
      n: listeningNum(q, i),
      options: q.options.map(o => `${o.letter}. ${o.text}`),
    }));

    const body = JSON.stringify({
      model: cfg.model || 'deepseek-chat',
      temperature: 0,
      max_tokens: 2048,
      messages: [
        { role: 'system', content: ASR_PROMPT },
        {
          role: 'user',
          content: '【录音转写】\n' + transcript.slice(0, 16000) +
            '\n\n【页面上的题目（只有选项）】\n' + JSON.stringify(items, null, 0),
        },
      ],
    });

    const res = await httpPost(cfg.apiBase.replace(/\/+$/, '') + '/chat/completions', {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + cfg.apiKey,
    }, body);
    if (res.status < 200 || res.status >= 300) throw new Error(`API ${res.status}: ${String(res.text).slice(0, 200)}`);

    const data = JSON.parse(res.text);
    const content = (data.choices && data.choices[0] && data.choices[0].message.content) || '';
    const cleaned = String(content).replace(/^\s*```(?:json)?/i, '').replace(/```\s*$/, '').trim();
    const s = cleaned.indexOf('{'), e = cleaned.lastIndexOf('}');
    if (s < 0 || e < 0) throw new Error('模型未返回 JSON');
    const parsed = JSON.parse(cleaned.slice(s, e + 1));
    const arr = parsed.answers || parsed.results || [];
    return arr.map(r => ({
      n: Number(r.n),
      a: extractMcqLetter(r.a),
      q: String(r.q || '').trim(),
      note: r.note || '',
    }));
  }


  /* =====================================================================
   * 4. 把答案写回页面
   * ===================================================================== */

  // 字母题（十五选十 / 段落匹配）：把 "C" / "C) crawling" / "crawling" 统一成字母；查不到返回 ''
  function toBankLetter(q, raw) {
    const s = String(raw || '').replace(/^["“]|["”]$/g, '').trim();
    const lm = s.match(/^([A-Z])(?:\s*[)）.\.、．:：\s]|$)/i);
    if (lm) return lm[1].toUpperCase();
    const w = s.toLowerCase().replace(/[^a-z'\- ]/g, '').trim();
    if (!w) return '';
    for (const b of (q && q.bank) || []) {
      const m = String(b).match(/^([A-Z])\s*[)）.\.、．:：]\s*(.+)$/);
      if (m && m[2].trim().toLowerCase() === w) return m[1].toUpperCase();
    }
    return '';
  }

  function fillOne(q, ans) {
    if (!ans) return false;

    if (q.type === 'mcq') {
      const raw = ans.a.trim().toUpperCase();
      // 答案可能是 "B" 也可能是 "B. sensible"，先按字母找
      let opt = q.options.find(o => o.letter === raw.charAt(0));
      // 字母对不上就按文字兜底匹配
      if (!opt) {
        const t = raw.replace(/^[A-D]\s*[.、．)）:：]?\s*/, '').toLowerCase();
        if (t) opt = q.options.find(o => o.text && o.text.toLowerCase() === t)
          || q.options.find(o => o.text && o.text.toLowerCase().includes(t));
      }
      if (!opt) return false;

      // 优先点我们抓到的那个 radio / label，最可靠
      if (opt.radio && opt.radio.isConnected) { opt.radio.click(); return true; }
      if (opt.el && opt.el.isConnected && opt.el.click) {
        opt.el.click();
        if (opt.radio && opt.radio.checked) return true;
        return true;
      }

      // 退而求其次：按文字在页面上找
      const target = findOptionElement(opt.text);
      if (target) { target.click(); return true; }
      return false;
    }

    if (q.inputEls && q.inputEls.length) {
      // 换题后旧题的输入框已从 DOM 移除，别当成填失败
      const live = q.inputEls.filter(el => el.isConnected);
      if (!live.length) return 'skip';
      let word = ans.a.replace(/^["“]|["”]$/g, '').trim();
      // 选词填空 / 段落匹配要求填单个字母（如模型回了 "C) crawling" 或 "crawling"，自动转成 "C"）
      if (q.letterMode) {
        const L = toBankLetter(q, word);
        if (!L) return false;
        word = L;
      }
      let ok = true;
      for (const el of live) ok = setInputValue(el, word) && ok;
      return ok;
    }
    return false;
  }

  function findOptionElement(optionText) {
    const needle = optionText.replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 40);
    if (!needle) return null;
    const nodes = document.querySelectorAll('label,li,div,span,p,button,a');
    let best = null;
    for (const n of nodes) {
      if (n.childElementCount > 3) continue;
      const t = (n.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
      if (!t) continue;
      if (t === needle || t.endsWith(needle) || t.includes(needle)) {
        // 取最贴近的（文字最短的）
        if (!best || t.length < best.len) best = { el: n, len: t.length };
      }
    }
    if (!best) return null;
    // 往上找可点击的载体（label / 带 radio 的容器）
    let el = best.el;
    for (let i = 0; i < 4 && el.parentElement; i++) {
      if (el.tagName === 'LABEL') return el;
      const radio = el.querySelector && el.querySelector('input[type=radio],input[type=checkbox]');
      if (radio) return radio;
      el = el.parentElement;
    }
    return best.el;
  }

  /* =====================================================================
   * 5. 题库（从「成绩报告 / 查看答题」页收集参考答案）
   * ---------------------------------------------------------------------
   * 报告页的结构：题号. 题干 (词根) … 答案: word
   * 收集后在作答页可以先用本地题库命中，省 token 也更准。
   * ===================================================================== */

  function loadBank() { return readJSON(BANK_KEY, []); }
  function saveBank(list) { writeJSON(BANK_KEY, list); }

  function tokens(s) {
    return (s || '').toLowerCase().match(/[a-z][a-z'\-]+/g) || [];
  }

  function similarity(a, b) {
    const ta = new Set(tokens(a));
    const tb = new Set(tokens(b));
    if (!ta.size || !tb.size) return 0;
    let inter = 0;
    for (const t of ta) if (tb.has(t)) inter++;
    return inter / Math.min(ta.size, tb.size);
  }

  // 题干归一化，用于自动入库去重
  function normStem(s) {
    return (s || '').toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 120);
  }

  // 把本次答出来的题自动存进本地题库（听力那种只有题号的跳过）
  function autoSaveToBank() {
    const bank = loadBank();
    const seen = new Set(bank.map(e => normStem(e.stem)));
    let added = 0;

    for (const q of state.current) {
      const a = state.answers.get(stemKey(q));
      if (!a || !a.a) continue;
      if (a.note === '题库命中') continue;          // 本来就是题库来的，不用再存
      if (q.type === 'cloze' || q.type === 'match') continue; // 字母选项依赖当次词库/段落顺序，不入本地题库
      const stem = (q.plain || '').trim();
      if (stem.length < 8) continue;                // "3." 这种没信息量
      if (!/[A-Za-z]{3,}/.test(stem)) continue;     // 至少得有点英文正文
      const key = normStem(stem);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      bank.push({ n: q.n || 0, stem: stem, answer: a.a, type: q.type || '', ts: Date.now() });
      added++;
    }

    if (!added) return 0;
    saveBank(bank.slice(-2000));                    // 只留最近 2000 条
    return added;
  }

  function lookupBank(q, bank) {
    let best = null;
    for (const e of bank) {
      const s = similarity(q.plain, e.stem);
      if (s > (best ? best.s : 0)) best = { s, entry: e };
    }
    if (best && best.s >= 0.72) return best.entry.answer;
    return null;
  }

  /* =====================================================================
   * 6. 界面
   * ===================================================================== */

  const CSS = `
  :host { all: initial; }
  * { box-sizing: border-box; }
  .wrap { position: fixed; right: 16px; bottom: 16px; z-index: 2147483646;
    font: 13px/1.55 -apple-system, "Segoe UI", "Microsoft YaHei", system-ui, sans-serif;
    color: #0f172a; }
  .fab { width: 48px; height: 48px; border-radius: 14px; border: none; cursor: pointer;
    background: linear-gradient(135deg,#0f172a,#1e3a8a); color: #fff; font-size: 16px; font-weight: 700;
    letter-spacing: -.02em; display: none; align-items: center; justify-content: center;
    box-shadow: 0 10px 26px rgba(15,23,42,.32), 0 0 0 1px rgba(255,255,255,.15) inset;
    transition: transform .16s ease, box-shadow .16s ease; }
  .fab:hover { transform: translateY(-2px); box-shadow: 0 14px 30px rgba(15,23,42,.38), 0 0 0 1px rgba(255,255,255,.22) inset; }
  .panel { width: 440px; max-width: calc(100vw - 24px); max-height: 78vh;
    background: rgba(255,255,255,.97); backdrop-filter: blur(18px); -webkit-backdrop-filter: blur(18px);
    border-radius: 16px; border: 1px solid rgba(15,23,42,.09);
    box-shadow: 0 20px 50px rgba(15,23,42,.18), 0 4px 12px rgba(15,23,42,.06);
    display: flex; flex-direction: column; overflow: hidden; }
  .panel.hide { display: none; }
  .hdr { display: flex; align-items: center; gap: 8px; padding: 11px 14px;
    background: linear-gradient(180deg,#f8fafc 0%,#ffffff 100%);
    border-bottom: 1px solid #eef2f6; cursor: grab; user-select: none; }
  .hdr.dragging { cursor: grabbing; }
  .brand { width: 24px; height: 24px; border-radius: 7px; flex-shrink: 0;
    background: linear-gradient(135deg,#2563eb,#0d9488); color: #fff;
    display: inline-flex; align-items: center; justify-content: center;
    font-size: 11px; font-weight: 800; letter-spacing: -.03em;
    box-shadow: 0 2px 6px rgba(37,99,235,.28); }
  .hdr .t { font-weight: 650; font-size: 13.5px; color: #0f172a; letter-spacing: -.01em; }
  .hdr .ver { font-size: 11px; color: #64748b; background: #f1f5f9; padding: 1px 6px;
    border-radius: 999px; font-weight: 500; }
  .hdr .sp { flex: 1; }
  .icon-btn { width: 26px; height: 26px; border-radius: 7px; border: none; background: transparent;
    color: #64748b; cursor: pointer; font-size: 14px; display: inline-flex; align-items: center; justify-content: center;
    transition: background .15s ease, color .15s ease; }
  .icon-btn:hover { background: #f1f5f9; color: #0f172a; }
  .body { background: #f8fafc; padding: 12px; overflow-y: auto; flex: 1; }
  .body::-webkit-scrollbar, .tx-box::-webkit-scrollbar, .bank-list::-webkit-scrollbar { width: 5px; height: 5px; }
  .body::-webkit-scrollbar-thumb, .tx-box::-webkit-scrollbar-thumb, .bank-list::-webkit-scrollbar-thumb {
    background: #cbd5e1; border-radius: 999px; }
  .body::-webkit-scrollbar-thumb:hover, .tx-box::-webkit-scrollbar-thumb:hover, .bank-list::-webkit-scrollbar-thumb:hover {
    background: #94a3b8; }
  .row { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 10px; }
  button.act { border: 1px solid #e2e8f0; background: #fff; color: #334155; border-radius: 8px;
    padding: 5px 10px; cursor: pointer; font-size: 12px; font-weight: 500;
    box-shadow: 0 1px 2px rgba(15,23,42,.04); transition: all .15s ease;
    display: inline-flex; align-items: center; gap: 4px; }
  button.act:hover { background: #f8fafc; border-color: #cbd5e1; color: #0f172a; }
  button.act:active { transform: translateY(.5px); }
  button.act.primary { background: #0f172a; border-color: #0f172a; color: #fff;
    box-shadow: 0 2px 6px rgba(15,23,42,.18); }
  button.act.primary:hover { background: #1e293b; border-color: #1e293b; color: #fff; }
  button.act.accent { background: #2563eb; border-color: #2563eb; color: #fff;
    box-shadow: 0 2px 6px rgba(37,99,235,.24); }
  button.act.accent:hover { background: #1d4ed8; border-color: #1d4ed8; color: #fff; }
  button.act.on { background: #059669; border-color: #059669; color: #fff;
    box-shadow: 0 2px 6px rgba(5,150,105,.24); }
  button.act.on:hover { background: #047857; border-color: #047857; color: #fff; }
  button.act.danger { color: #dc2626; border-color: #fecaca; background: #fff; }
  button.act.danger:hover { background: #fef2f2; border-color: #fca5a5; color: #b91c1c; }
  button.act:disabled { opacity: .45; cursor: not-allowed; box-shadow: none; transform: none; }
  .summary { background: #fff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 8px 10px;
    margin-bottom: 10px; }
  .summary-top { display: flex; align-items: center; justify-content: space-between; gap: 8px;
    font-size: 12px; color: #475569; margin-bottom: 6px; }
  .summary-pill { font-size: 11px; font-weight: 600; color: #047857; background: #ecfdf5;
    border: 1px solid #a7f3d0; padding: 1px 7px; border-radius: 999px; }
  .summary-pill.idle { color: #64748b; background: #f1f5f9; border-color: #e2e8f0; }
  .prog { height: 3px; border-radius: 999px; background: #e2e8f0; overflow: hidden; }
  .prog-fill { height: 100%; background: linear-gradient(90deg,#10b981,#059669); border-radius: 999px;
    transition: width .25s ease; }
  .stat { font-size: 12px; color: #64748b; margin: 2px 0 8px; line-height: 1.5; }
  .q { background: #fff; border: 1px solid #e2e8f0; border-radius: 11px; padding: 10px 12px;
    margin-bottom: 8px; box-shadow: 0 1px 2px rgba(15,23,42,.03); transition: border-color .15s ease; }
  .q:hover { border-color: #cbd5e1; }
  .q.done { border-left: 3px solid #10b981; }
  .q .qt { font-size: 12px; color: #64748b; display: flex; gap: 6px; align-items: center;
    flex-wrap: wrap; margin-bottom: 5px; }
  .qnum { font-size: 11px; font-weight: 700; color: #334155; background: #f1f5f9;
    padding: 1px 6px; border-radius: 5px; }
  .tag { border-radius: 5px; padding: 1px 6px; font-size: 11px; font-weight: 600; }
  .tag-form { background: #eef2ff; color: #4338ca; }
  .tag-bank, .tag-cloze { background: #f0fdfa; color: #0f766e; }
  .tag-match { background: #fffbeb; color: #b45309; }
  .tag-mcq { background: #eff6ff; color: #1d4ed8; }
  .tag-listen { background: #f5f3ff; color: #6d28d9; }
  .tag-fill { background: #f1f5f9; color: #475569; }
  .hint-pill { font-size: 11px; color: #64748b; background: #f8fafc; border: 1px solid #e2e8f0;
    padding: 0 6px; border-radius: 5px; }
  .q .stem { font-size: 13px; line-height: 1.6; color: #1e293b; word-break: break-word; }
  .q .opts { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 7px; }
  .q .opt { font-size: 12px; padding: 2px 8px; border-radius: 6px; background: #f8fafc;
    border: 1px solid #e2e8f0; color: #475569; word-break: break-word; }
  .q .opt.hit { background: #ecfdf5; border-color: #a7f3d0; color: #047857; font-weight: 600; }
  .q .ans-row { margin-top: 8px; padding-top: 7px; border-top: 1px dashed #f1f5f9;
    display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
  .ans-pill { display: inline-block; padding: 2px 9px; border-radius: 6px; background: #ecfdf5;
    color: #047857; font-weight: 700; font-size: 13px; border: 1px solid #a7f3d0; word-break: break-word; }
  .ans-wait { font-size: 12px; color: #94a3b8; }
  .q .note { color: #64748b; font-weight: 400; font-size: 12px; }
  .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 11px; padding: 11px 12px;
    margin-bottom: 10px; box-shadow: 0 1px 2px rgba(15,23,42,.03); }
  .card-title { font-size: 12px; font-weight: 650; color: #0f172a; margin-bottom: 8px;
    display: flex; align-items: center; gap: 6px; }
  .cfg label { display: block; font-size: 12px; color: #64748b; margin: 8px 0 3px; font-weight: 500; }
  .cfg label:first-child { margin-top: 0; }
  .cfg input[type=text], .cfg input[type=password] { width: 100%; background: #f8fafc;
    border: 1px solid #e2e8f0; border-radius: 8px; padding: 7px 10px; font-size: 12px; color: #0f172a;
    outline: none; transition: border-color .15s ease, box-shadow .15s ease, background .15s ease; }
  .cfg input[type=text]:focus, .cfg input[type=password]:focus { background: #fff; border-color: #2563eb;
    box-shadow: 0 0 0 3px rgba(37,99,235,.12); }
  .cfg .chk { display: flex; align-items: center; gap: 8px; margin-top: 8px; }
  .cfg .chk input { accent-color: #2563eb; width: 15px; height: 15px; cursor: pointer; margin: 0; }
  .cfg .chk label { margin: 0; color: #334155; cursor: pointer; font-weight: 400; }
  .cfg code { background: #f1f5f9; color: #0f172a; padding: 1px 5px; border-radius: 4px;
    font-size: 11.5px; font-family: ui-monospace, Consolas, monospace; }
  .au-card { background: #fff; border: 1px solid #e2e8f0; border-radius: 11px; padding: 9px 11px;
    margin-bottom: 8px; }
  .au-card.active { border-color: #a7f3d0; background: #fcfffd; }
  .au-head { display: flex; gap: 8px; align-items: flex-start; font-size: 12px; cursor: pointer; }
  .au-head input { accent-color: #059669; width: 15px; height: 15px; margin-top: 2px; cursor: pointer; flex-shrink: 0; }
  .au-name { word-break: break-all; color: #1e293b; font-weight: 500; }
  .badge-cur { display: inline-block; font-size: 10.5px; font-weight: 700; color: #047857;
    background: #ecfdf5; border: 1px solid #a7f3d0; border-radius: 5px; padding: 0 5px; margin-right: 4px; }
  .au-meta { display: block; font-size: 11px; color: #94a3b8; font-weight: 400; margin-top: 2px; }
  .tx-box { white-space: pre-wrap; font-size: 12px; line-height: 1.65; color: #1e293b;
    background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 8px 10px;
    margin-top: 7px; max-height: 190px; overflow: auto; }
  .tx-empty { font-size: 11.5px; color: #94a3b8; margin-top: 5px; padding-left: 23px; }
  .bank-list { max-height: 310px; overflow: auto; border: 1px solid #e2e8f0; border-radius: 10px;
    background: #fff; }
  .bank-row { display: flex; align-items: baseline; gap: 8px; padding: 7px 10px;
    border-bottom: 1px solid #f1f5f9; font-size: 12px; }
  .bank-row:last-child { border-bottom: none; }
  .bank-stem { color: #64748b; word-break: break-word; flex: 1; }
  .empty { border: 1px dashed #cbd5e1; border-radius: 12px; background: #fff; color: #64748b;
    text-align: center; padding: 26px 16px; font-size: 12.5px; line-height: 1.7; }
  .empty-ic { font-size: 22px; margin-bottom: 6px; opacity: .75; }
  .ftr { background: #fff; border-top: 1px solid #eef2f6; padding: 8px 12px; display: flex; gap: 4px;
    align-items: center; font-size: 12px; color: #64748b; }
  .dot { width: 7px; height: 7px; border-radius: 50%; background: #94a3b8; flex-shrink: 0; }
  .dot.busy { background: #2563eb; animation: pulse 1.2s ease-in-out infinite; }
  .dot.ok { background: #10b981; }
  @keyframes pulse { 0%,100% { opacity: 1; transform: scale(1); } 50% { opacity: .4; transform: scale(.85); } }
  .status { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 160px; font-size: 12px; }
  .ftr .sp { flex: 1; }
  .ftr-btn { padding: 4px 8px; border-radius: 7px; border: 1px solid transparent; background: transparent;
    color: #475569; font-size: 12px; font-weight: 500; cursor: pointer; transition: all .15s ease; }
  .ftr-btn:hover { background: #f1f5f9; color: #0f172a; }
  .ftr-btn.active { background: #eff6ff; color: #2563eb; border-color: #bfdbfe; font-weight: 600; }
  `;

  let ui = null;       // { host, root, panel, bodyEl, ... }
  let state = {
    current: [],        // 当前屏幕上的题目（换题直接替换，不累积，也不依赖题号）
    answers: new Map(), // key: 题干指纹 → { a, note }
    transcripts: new Map(), // key: 音频地址 → 转写文本（同一地址内容不变，只转一次）
    lastAsrDebug: null,
    lastAdvancedKey: '',
    screenSig: '',          // 当前这一屏的题目指纹
    screenAt: 0,            // 换到这一屏的时间（用来判断哪些音频是本屏播放的）
    screenAudio: [],        // 本屏作答实际用到的音频
    prevScreenAudio: [],    // 上一屏用到的音频（避免串屏）
    audioOverride: null,    // 手动选段：{ sig, urls }
    audioTimer: null,
    audioView: [],          // 转写面板里列出的音频（按钮按下标取）
    lastHow: '',            // 最近一次选段方式
    nextTimer: null,
    busy: false,
    view: 'main',
    autoOpened: false,
  };

  // 题干指纹：按内容缓存答案，同一道题再看一次能直接出答案，跟题号无关
  function stemKey(q) {
    if (!q) return '';
    let s = q.plain || '';
    // 听力题题干只有「3.」这种题号：拼上选项，否则换一套卷子同题号会误用旧答案
    if (q.options && q.options.length && s.replace(/[\d.、．\s]/g, '').length < 3) {
      s += '|' + q.options.map(o => o.text).join('|');
    }
    return s.toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 160);
  }

  function mountUI() {
    if (ui) return ui;

    const host = document.createElement('div');
    host.id = 'itest-vocab-helper-host';
    host.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483646;';
    document.body.appendChild(host);
    panelHost = host;

    const root = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = CSS;
    root.appendChild(style);

    const wrap = document.createElement('div');
    wrap.className = 'wrap';
    const fab = document.createElement('button');
    fab.className = 'fab';
    fab.textContent = 'iT';
    fab.title = 'iTEST 答题助手（Alt+Q）';
    const panel = document.createElement('div');
    panel.className = 'panel hide';

    panel.innerHTML = `
      <div class="hdr" title="拖动可移动面板，双击复位">
        <span class="brand">iT</span>
        <span class="t">iTEST 答题助手</span>
        <span class="ver">v${VERSION}</span>
        <span class="sp"></span>
        <button class="icon-btn" data-act="min" title="收起（Alt+Q）">—</button>
      </div>
      <div class="body"></div>
      <div class="ftr">
        <span class="dot"></span>
        <span class="status">就绪</span>
        <span class="sp"></span>
        <button class="ftr-btn" data-act="cfg">设置</button>
        <button class="ftr-btn" data-act="bank">题库</button>
        <button class="ftr-btn" data-act="transcript">转写</button>
        <button class="ftr-btn" data-act="diag">诊断</button>
      </div>`;

    wrap.appendChild(fab);
    wrap.appendChild(panel);
    root.appendChild(wrap);

    const hdrEl = panel.querySelector('.hdr');
    hdrEl.addEventListener('mousedown', ev => {
      if (ev.button !== 0 || (ev.target.closest && ev.target.closest('button'))) return;
      const rect = wrap.getBoundingClientRect();
      const sx = ev.clientX, sy = ev.clientY;
      wrap.style.left = rect.left + 'px';
      wrap.style.top = rect.top + 'px';
      wrap.style.right = 'auto';
      wrap.style.bottom = 'auto';
      hdrEl.classList.add('dragging');
      const onMove = mv => {
        const nl = Math.max(8, Math.min(window.innerWidth - rect.width - 8, rect.left + mv.clientX - sx));
        const nt = Math.max(8, Math.min(window.innerHeight - 60, rect.top + mv.clientY - sy));
        wrap.style.left = nl + 'px';
        wrap.style.top = nt + 'px';
      };
      const onUp = () => {
        hdrEl.classList.remove('dragging');
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });
    hdrEl.addEventListener('dblclick', ev => {
      if (ev.target.closest && ev.target.closest('button')) return;
      wrap.style.left = '';
      wrap.style.top = '';
      wrap.style.right = '16px';
      wrap.style.bottom = '16px';
    });

    ui = {
      host, root, panel, fab,
      bodyEl: panel.querySelector('.body'),
      statusEl: panel.querySelector('.status'),
      dotEl: panel.querySelector('.dot'),
      ftrBtns: [...panel.querySelectorAll('.ftr-btn')],
    };
    fab.addEventListener('click', () => togglePanel(true));
    panel.addEventListener('click', onPanelClick);

    // 先只露悬浮按钮，识别到题目（或报告页）再自动展开
    togglePanel(false);
    render();
    return ui;
  }

  function togglePanel(show) {
    if (!ui) return;
    if (show === undefined) show = ui.panel.classList.contains('hide');
    ui.panel.classList.toggle('hide', !show);
    ui.fab.style.display = show ? 'none' : 'inline-flex';
  }

  function setStatus(s) {
    if (!ui) return;
    ui.statusEl.textContent = s;
    ui.statusEl.title = s;
    if (ui.dotEl) {
      let cls = 'dot';
      if (state.busy || /中…|转写|下载|等待/.test(s)) cls = 'dot busy';
      else if (/已出答案|已填入|完成|就绪/.test(s)) cls = 'dot ok';
      ui.dotEl.className = cls;
    }
  }

  function onPanelClick(e) {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    if (act === 'min') return togglePanel(false);
    if (act === 'cfg') { state.view = state.view === 'cfg' ? 'main' : 'cfg'; return render(); }
    if (act === 'bank') { state.view = state.view === 'bank' ? 'main' : 'bank'; return render(); }
    if (act === 'diag') return doDiagnose();
    if (act === 'transcript') { state.view = state.view === 'transcript' ? 'main' : 'transcript'; return render(); }
    if (act === 'scan') return doScan();
    if (act === 'solve') return doSolve(true);
    if (act === 'fill') return doFill();
    if (act === 'next') return goNext();
    if (act === 'reaudio') {
      if (state.busy) return toast('正在转写/作答中，请稍候', 2000);
      resetAudioCache();
      toast('已清空转写缓存，重新转写本屏音频…', 2500);
      state.view = 'main';
      render();
      return doSolve(true);
    }
    if (act === 'useaudio') {
      if (state.busy) return toast('正在转写/作答中，请稍候', 2000);
      const picked = [...ui.bodyEl.querySelectorAll('input[data-au]:checked')]
        .map(i => state.audioView[Number(i.dataset.au)]).filter(Boolean);
      if (!picked.length) return toast('先勾选要用的音频', 2000);
      // 按播放（或加载）先后排，正文在前、提问在后
      const t = e => e.plays.length ? e.plays[0] : e.seen;
      picked.sort((a, b) => t(a) - t(b));
      state.audioOverride = { sig: state.screenSig, urls: picked.map(e => e.url) };
      toast(`已手动指定 ${picked.length} 段音频，重新作答…`, 2500);
      state.view = 'main';
      render();
      return doSolve(true);
    }
    if (act === 'autoaudio') {
      if (state.busy) return toast('正在转写/作答中，请稍候', 2000);
      state.audioOverride = null;
      toast('已恢复自动选段', 2000);
      state.view = 'main';
      render();
      return doSolve(true);
    }
    if (act === 'copytrans') {
      const used = (state.screenAudio || []).filter(u => state.transcripts.has(u));
      const urls = used.length ? used : [...state.transcripts.keys()];
      const text = urls.map(u => state.transcripts.get(u)).join('\n\n----\n\n');
      if (!text) return toast('还没有转写', 2000);
      navigator.clipboard.writeText(text).then(() => toast(used.length ? '本屏转写已复制' : '转写已复制'), () => toast('复制失败'));
      return;
    }
    if (act === 'copy') return doCopy();
    if (act === 'auto') {
      const on = !(cfg.autoFill && cfg.autoNext);
      cfg.autoFill = on;
      cfg.autoNext = on;
      writeJSON(CFG_KEY, cfg);
      toast(on ? '自动模式：开（出答案→填入→下一题）' : '自动模式：关');
      if (on) runAuto();
      return render();
    }
    if (act === 'harvest') return doHarvest();
    if (act === 'savecfg') return saveCfgFromUI();
    if (act === 'clearbank') {
      saveBank([]);
      toast('题库已清空');
      return render();
    }
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  const TYPE_LABEL = { form: '单词填空', bank: '选词填空', cloze: '选词填空', match: '段落匹配', mcq: '选择题', fill: '填空' };

  function render() {
    if (!ui) return;
    if (ui.ftrBtns) ui.ftrBtns.forEach(b => b.classList.toggle('active', b.dataset.act === state.view));
    const b = ui.bodyEl;

    if (state.view === 'cfg') { b.innerHTML = renderCfg(); return; }
    if (state.view === 'bank') { b.innerHTML = renderBank(); return; }
    if (state.view === 'transcript') { b.innerHTML = renderTranscript(); return; }

    const qs = state.current;
    const answered = qs.filter(q => state.answers.has(stemKey(q))).length;
    const autoOn = cfg.autoFill && cfg.autoNext;
    const pct = qs.length ? Math.round((answered / qs.length) * 100) : 0;

    let html = `
      <div class="row">
        <button class="act" data-act="scan">扫描题目</button>
        <button class="act accent" data-act="solve" ${qs.length ? '' : 'disabled'}>AI 作答</button>
        <button class="act primary" data-act="fill" ${answered ? '' : 'disabled'}>填入页面</button>
        <button class="act" data-act="next">下一题</button>
        <button class="act ${autoOn ? 'on' : ''}" data-act="auto" title="自动：出答案→填入→下一题">自动：${autoOn ? '开' : '关'}</button>
        <button class="act" data-act="copy" ${qs.length ? '' : 'disabled'}>复制</button>
      </div>`;

    if (qs.length) {
      html += `
      <div class="summary">
        <div class="summary-top">
          <span>当前屏幕 <b>${qs.length}</b> 题${state.answers.size ? ` · 累计 ${state.answers.size} 题` : ''}</span>
          <span class="summary-pill ${answered ? '' : 'idle'}">${answered ? `已答 ${answered}/${qs.length}` : '待作答'}</span>
        </div>
        <div class="prog"><div class="prog-fill" style="width:${pct}%"></div></div>
      </div>`;
    }

    if (!qs.length) {
      html += `<div class="empty"><div class="empty-ic">📝</div>还没有识别到题目<br>请在 iTEST 作答页面点「扫描题目」，或按 <code>Alt + Q</code> 随时呼出</div>`;
    } else {
      html += qs.map((q, i) => {
        const a = state.answers.get(stemKey(q));
        const isListen = isListeningQ(q);
        const tag = isListen ? '听力' : (TYPE_LABEL[q.type] || q.type);
        const tagCls = isListen ? 'listen' : (q.type || 'fill');
        const hitLetter = a && a.a ? String(a.a).trim().toUpperCase().charAt(0) : '';
        return `<div class="q ${a ? 'done' : ''}">
          <div class="qt">
            <span class="qnum">#${q.n || i + 1}</span>
            <span class="tag tag-${esc(tagCls)}">${esc(tag)}</span>
            ${q.hint ? `<span class="hint-pill">词根: ${esc(q.hint)}</span>` : ''}
          </div>
          <div class="stem">${esc(q.plain)}</div>
          ${q.options.length ? `<div class="opts">${q.options.map(o => `<span class="opt ${hitLetter === o.letter ? 'hit' : ''}">${o.letter}. ${esc(o.text)}</span>`).join('')}</div>` : ''}
          <div class="ans-row">
            ${a ? `<span class="ans-pill">→ ${esc(a.a)}</span>${a.note ? `<span class="note">${esc(a.note)}</span>` : ''}`
                : `<span class="ans-wait">待作答…</span>`}
          </div>
        </div>`;
      }).join('');
    }

    b.innerHTML = html;
  }

  function renderCfg() {
    return `<div class="cfg">
      <div class="row"><button class="act" data-act="cfg">← 返回</button></div>
      <div class="card">
        <div class="card-title">对话模型（LLM）</div>
        <label>API 地址</label>
        <input type="text" id="cfg-base" value="${esc(cfg.apiBase)}" placeholder="https://api.deepseek.com">
        <label>模型</label>
        <input type="text" id="cfg-model" value="${esc(cfg.model)}" placeholder="deepseek-chat">
        <label>API Key</label>
        <input type="password" id="cfg-key" value="${esc(cfg.apiKey)}" placeholder="sk-...">
      </div>
      <div class="card">
        <div class="card-title">自动化选项</div>
        <div class="chk"><input type="checkbox" id="cfg-solve" ${cfg.autoSolve ? 'checked' : ''}><label for="cfg-solve">换题后自动出答案</label></div>
        <div class="chk"><input type="checkbox" id="cfg-fill" ${cfg.autoFill ? 'checked' : ''}><label for="cfg-fill">拿到答案后自动填入页面</label></div>
        <div class="chk"><input type="checkbox" id="cfg-next" ${cfg.autoNext ? 'checked' : ''}><label for="cfg-next">填入后自动跳到下一题</label></div>
      </div>
      <div class="card">
        <div class="card-title">听力转写（ASR）</div>
        <div class="stat" style="margin-bottom:6px">听力题只有选项、题干在录音里，必须先转写。</div>
        <label>转写 API 地址</label>
        <input type="text" id="cfg-asrbase" value="${esc(cfg.asrBase)}" placeholder="https://api.siliconflow.cn/v1">
        <label>转写模型</label>
        <input type="text" id="cfg-asrmodel" value="${esc(cfg.asrModel)}" placeholder="FunAudioLLM/SenseVoiceSmall">
        <label>转写 Key</label>
        <input type="password" id="cfg-asrkey" value="${esc(cfg.asrKey)}" placeholder="在 siliconflow.cn 控制台创建">
        <div class="stat" style="margin:8px 0 0">转写不准可换 Whisper：地址 <code>https://api.groq.com/openai/v1</code>，模型 <code>whisper-large-v3</code>（模型名含 whisper 时会自动指定英文）。</div>
      </div>
      <div class="row" style="margin-bottom:4px"><button class="act accent" data-act="savecfg">保存设置</button></div>
    </div>`;
  }

  function renderBank() {
    const bank = loadBank();
    return `<div class="cfg">
      <div class="row">
        <button class="act" data-act="bank">← 返回</button>
        <button class="act accent" data-act="harvest">从本页收集参考答案</button>
        <button class="act danger" data-act="clearbank" ${bank.length ? '' : 'disabled'}>清空</button>
      </div>
      <div class="card">
        <div class="card-title">本地题库 · 共 ${bank.length} 条</div>
        <div class="stat" style="margin-bottom:0">在「已结束训练 → 查看答题」的成绩报告页点收集，以后同类题可离线命中，不花 token。</div>
      </div>
      <div class="bank-list">
        ${bank.slice(-40).reverse().map(e => `<div class="bank-row">
          <span class="ans-pill">${esc(e.answer)}</span>
          <span class="bank-stem">${esc((e.stem || '').slice(0, 80))}</span></div>`).join('')
          || '<div class="empty" style="border:none;padding:20px">暂无题库记录</div>'}
      </div>
    </div>`;
  }

  function saveCfgFromUI() {
    const get = id => ui.root.getElementById(id);
    cfg.apiBase = get('cfg-base').value.trim();
    cfg.model = get('cfg-model').value.trim();
    cfg.apiKey = get('cfg-key').value.trim();
    cfg.autoSolve = get('cfg-solve').checked;
    cfg.autoFill = get('cfg-fill').checked;
    cfg.autoNext = get('cfg-next').checked;
    cfg.asrBase = get('cfg-asrbase').value.trim() || DEFAULTS.asrBase;
    cfg.asrModel = get('cfg-asrmodel').value.trim() || DEFAULTS.asrModel;
    cfg.asrKey = get('cfg-asrkey').value.trim();
    writeJSON(CFG_KEY, cfg);
    toast('设置已保存');
    state.view = 'main';
    render();
  }

  /* ---------------- 动作 ---------------- */

  function doScan() {
    // 只看当前屏幕：识别到什么就显示什么，不做累加、不依赖题号
    const { questions } = parseQuestions();
    state.current = questions;
    markScreen(questions.map(stemKey).join(','));
    render();
    setStatus(`当前屏幕：${questions.length} 题`);
  }

  // 当前这题还没有答案、且开了自动作答时，自动请求一次
  function maybeAutoSolve() {
    if (!cfg.autoSolve || state.busy) return;
    // fill 是通过兜底猜出来的题，信息不足，别自动花钱
    const trusted = q => q.type === 'form' || q.type === 'bank' || q.type === 'cloze' || q.type === 'match' || q.type === 'mcq';
    const todo = state.current.filter(q => !state.answers.has(stemKey(q)) && trusted(q));
    if (todo.length) doSolve();
  }

  async function doSolve(force) {
    if (state.busy) return;
    if (!state.current.length) return toast('先扫描题目');
    if (!cfg.apiKey) { state.view = 'cfg'; render(); return toast('先填 API Key'); }

    // 听力：只有选项、没有题干 → 走「抓音频 → 转写 → 作答」这条路
    if (state.current.every(isListeningQ)) return doSolveListening(force);

    state.busy = true;
    setStatus('作答中…');
    const bank = loadBank();
    const todo = [];

    // 先用本地题库 + 已答缓存命中（手动点「AI 作答」则忽略缓存，强制重算）
    if (force) state.current.forEach(q => state.answers.delete(stemKey(q)));
    for (const q of state.current) {
      if (state.answers.has(stemKey(q))) continue;
      const hit = (q.type === 'cloze' || q.type === 'match') ? null : lookupBank(q, bank);
      if (hit) state.answers.set(stemKey(q), { a: hit, note: '题库命中' });
      else todo.push(q);
    }
    render();

    let solvedOk = false;
    try {
      if (todo.length) {
        const res = await solveAll(todo, (done, total) => setStatus(`作答中… ${done}/${total}`));
        // solveAll 的 key 是批次内序号
        for (let i = 0; i < todo.length; i++) {
          const ans = res.get(i);
          if (!ans) continue;
          if (todo[i].letterMode) {
            const L = toBankLetter(todo[i], ans.a);
            if (L && L !== String(ans.a).trim()) ans.note = [ans.a, ans.note].filter(Boolean).join(' · ');
            if (L) ans.a = L;
          }
          state.answers.set(stemKey(todo[i]), ans);
        }
      }
      const savedN = autoSaveToBank();
      if (savedN) toast(`已自动入库 +${savedN} 题`, 1800);

      const missing = state.current.filter(q => !state.answers.has(stemKey(q)));
      setStatus(missing.length ? `完成，${missing.length} 题无答案` : '当前题目已出答案');
      render();
      if (cfg.autoFill) doFill();
      solvedOk = true;
    } catch (err) {
      console.error('[iTEST助手]', err);
      setStatus('出错');
      toast('作答失败：' + err.message, 4000);
    } finally {
      state.busy = false;
      if (solvedOk) scheduleNext();
    }
  }

  // force：手动点「AI 作答」，本屏没检测到音频时也退而求其次拿最近一段试
  // refresh：已经答过，但本屏又播了新的一段，带上新段重算
  async function doSolveListening(force, refresh) {
    if (!cfg.asrKey) { state.view = 'cfg'; render(); return toast('先在设置里填语音转写 Key', 4000); }
    if (state.busy) return;

    if (force) state.current.forEach(q => state.answers.delete(stemKey(q)));
    if (!force && !refresh && state.current.every(q => state.answers.has(stemKey(q)))) return;

    const sig = state.screenSig;
    const qs = state.current.slice();
    state.busy = true;
    try {
      const got = await transcribeForScreen(!!force);
      if (!got) {
        setStatus('听力：等待本屏音频开始播放…（播放后自动转写作答）');
        return;
      }
      if (state.screenSig !== sig) return;           // 转写期间已经换屏，作废
      state.lastHow = got.how;

      setStatus('听力作答中…');
      const list = await askListening(got.text, qs);
      if (state.screenSig !== sig) return;
      const byN = new Map(list.map(r => [r.n, r]));

      qs.forEach((q, i) => {
        const ans = byN.get(listeningNum(q, i)) || list[i] || null;
        if (!ans || !ans.a) return;
        const note = [ans.note || '听力', ans.q ? 'Q: ' + ans.q : ''].filter(Boolean).join(' · ');
        state.answers.set(stemKey(q), { a: ans.a, note });
      });

      const HOW = { played: '本屏播放', element: '当前播放器', loaded: '本屏加载', manual: '手动指定', guess: '最近一段，未确认是本屏' };
      const missing = qs.filter(q => !state.answers.has(stemKey(q)));
      const src = `依据 ${got.parts.length} 段音频（${HOW[got.how] || got.how}）${got.failed ? `，${got.failed} 段转写失败` : ''}`;
      setStatus(missing.length ? `完成，${missing.length} 题无答案；${src}` : `已出答案；${src}`);
      if (got.how === 'guess') toast('本屏还没检测到音频播放，先用了最近一段；不对就到「转写」里手动选段', 4500);
      render();
      if (cfg.autoFill) doFill();
      // 听力不自动翻页：题目录音可能还没播完，翻走会漏掉后面的段
    } catch (err) {
      console.error('[iTEST助手] 听力', err);
      setStatus('出错');
      toast('听力作答失败：' + err.message, 5000);
    } finally {
      state.busy = false;
    }
  }

  function doFill() {
    let ok = 0, fail = 0;
    for (const q of state.current) {
      const a = state.answers.get(stemKey(q));
      if (!a) continue;
      const r = fillOne(q, a);
      if (r === 'skip') continue;
      if (r) ok++; else fail++;
    }
    setStatus(`已填入 ${ok} 题${fail ? `，${fail} 题未填` : ''}`);
    toast(fail ? `填入 ${ok} 题，${fail} 题需要手动` : `已填入 ${ok} 题`);
    return ok;
  }

  /* ---------------- 翻页 / 自动模式 ---------------- */

  // 找页面上「下一题」「第一题」这类按钮（取文字最贴切的最深节点）
  function findPageText(text) {
    let best = null, bestDepth = -1;
    const nodes = document.querySelectorAll('a, button, li, span, div');
    for (const n of nodes) {
      if (n.childElementCount > 1) continue;
      if ((n.textContent || '').trim() !== text) continue;
      let d = 0, p = n;
      while (p) { d++; p = p.parentElement; }
      if (d > bestDepth) { bestDepth = d; best = n; }
    }
    return best;
  }

  function isDisabledish(el) {
    if (!el) return true;
    const cls = typeof el.className === 'string' ? el.className : '';
    if (/dis|disabled/i.test(cls)) return true;
    if (el.getAttribute && el.getAttribute('aria-disabled') === 'true') return true;
    return false;
  }

  function goNext() {
    const el = findPageText('下一题');
    if (!el) { toast('没找到「下一题」按钮', 2500); return false; }
    if (isDisabledish(el) || isDisabledish(el.parentElement)) {
      toast('已经是最后一题了', 2500);
      return false;
    }
    el.click();
    setStatus('已翻到下一题');
    lastSig = '';                                  // 强制下次重新解析
    setTimeout(() => autoScan(true), 1000);
    return true;
  }

  // 自动模式：一次作答流程跑完后自动翻页
  function scheduleNext() {
    if (!cfg.autoNext || state.busy) return;
    const key = state.current.map(stemKey).join('|');
    if (!key || key === state.lastAdvancedKey) return;   // 这题已经翻过，避免死循环
    clearTimeout(state.nextTimer);
    state.nextTimer = setTimeout(() => {
      if (!cfg.autoNext || state.busy) return;
      state.lastAdvancedKey = key;
      goNext();
    }, 1400);
  }

  async function runAuto() {
    if (state.busy) return;
    if (!state.current.length) doScan();
    if (!state.current.length) return toast('这一屏没识别到题目', 2500);

    const todo = state.current.filter(q => !state.answers.has(stemKey(q)));
    if (todo.length) await doSolve(false);
    else { doFill(); if (!state.current.every(isListeningQ)) scheduleNext(); }
  }

  // 清空所有音频相关的状态与转写缓存，下次作答会重新扫描候选、重新下载转写
  function resetAudioCache() {
    state.audioOverride = null;
    state.screenAudio = [];
    state.transcripts.clear();
    lastSig = '';
  }

  function fmtTime(t) {
    if (!t) return '';
    const d = new Date(t);
    return [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, '0')).join(':');
  }

  function renderTranscript() {
    const cur = new Set(state.screenAudio || []);
    const ov = state.audioOverride && state.audioOverride.sig === state.screenSig ? state.audioOverride.urls : null;
    const sel = new Set(ov || state.screenAudio || []);
    // 最近播放 / 加载的在前
    const list = audioLog.slice()
      .sort((a, b) => (lastPlay(b) || b.seen) - (lastPlay(a) || a.seen))
      .slice(0, 15);
    state.audioView = list;

    const head = `<div class="row">
        <button class="act" data-act="transcript">← 返回</button>
        <button class="act accent" data-act="useaudio" ${list.length ? '' : 'disabled'}>用勾选的重算</button>
        <button class="act" data-act="autoaudio" ${ov ? '' : 'disabled'}>恢复自动选段</button>
        <button class="act" data-act="reaudio">重新转写</button>
        <button class="act" data-act="copytrans" ${state.transcripts.size ? '' : 'disabled'}>复制</button>
      </div>`;

    if (!list.length) {
      return `<div class="cfg">${head}
        <div class="empty"><div class="empty-ic">🎧</div>还没捕获到音频<br>点一下页面上的播放 /「开始听力考试」，音频开始播放就会自动转写作答</div>
      </div>`;
    }

    const HOW = { played: '本屏播放', element: '当前播放器', loaded: '本屏加载', manual: '手动指定', guess: '最近一段（未确认）' };
    return `<div class="cfg">${head}
      <div class="card">
        <div class="stat" style="margin:0">本屏用了 <b>${cur.size}</b> 段${state.lastHow ? `（${esc(HOW[state.lastHow] || state.lastHow)}）` : ''}，共捕获 <b>${audioLog.length}</b> 段。抓错了就勾选正确的段（可多选）再点「用勾选的重算」。</div>
      </div>
      ${list.map((e, i) => {
        const tx = state.transcripts.get(e.url);
        let name = String(e.url).split(/[?#]/)[0].split('/').pop() || e.url;
        try { name = decodeURIComponent(name); } catch (err) { /* keep raw */ }
        name = name.slice(0, 60);
        const when = e.plays.length ? `▶ ${fmtTime(lastPlay(e))}` : `⇣ ${fmtTime(e.seen)}`;
        const meta = [when, e.dur ? `${Math.round(e.dur)}s` : '', e.plays.length > 1 ? `播放${e.plays.length}次` : ''].filter(Boolean).join(' · ');
        return `<div class="au-card ${cur.has(e.url) ? 'active' : ''}">
          <label class="au-head">
            <input type="checkbox" data-au="${i}" ${sel.has(e.url) ? 'checked' : ''}>
            <span class="au-name">${cur.has(e.url) ? '<span class="badge-cur">本屏</span>' : ''}${esc(name)}
              <span class="au-meta">${esc(meta)}</span></span>
          </label>
          ${tx ? `<div class="tx-box">${esc(tx)}</div>` : `<div class="tx-empty">（未转写）</div>`}
        </div>`;
      }).join('')}
    </div>`;
  }

  function doCopy() {
    const text = state.current.map(q => {
      const a = state.answers.get(stemKey(q));
      return `${q.plain}\n   → ${a ? a.a : '（未作答）'}`;
    }).join('\n\n');
    navigator.clipboard.writeText(text).then(
      () => toast('已复制到剪贴板'),
      () => toast('复制失败')
    );
  }

  function doHarvest() {
    const found = harvestFromReport();
    if (!found.length) return toast('本页没找到「答案」块，请在成绩报告页使用', 3000);
    const bank = loadBank();
    const seen = new Set(bank.map(e => (e.stem || '').slice(0, 80)));
    let added = 0;
    for (const f of found) {
      const key = (f.stem || '').slice(0, 80);
      if (seen.has(key)) continue;
      seen.add(key);
      bank.push(f);
      added++;
    }
    saveBank(bank);
    toast(`收集 ${found.length} 条，新增 ${added} 条`);
    render();
  }

  function redactUrl(u) {
    return String(u || '').replace(/([?&#](?:token|accidToken|ticket|sid|session|auth|signature|sig)[^=&#]*=)[^&#]*/gi, '$1***');
  }

  function doDiagnose() {
    const { questions, inputs } = parseQuestions();
    let sample = '';
    try {
      const lines = flatten(document.body).text.split('\n').map(s => s.trim()).filter(Boolean);
      sample = lines.map((ln, idx) => (idx > 0 && /^(姓\s*名|学\s*号)\s*[:：]?$/.test(lines[idx - 1]) ? '***' : ln))
        .slice(0, 60).join('\n');
    } catch (e) { sample = '（扁平化失败：' + e.message + '）'; }
    const info = {
      url: redactUrl(location.href),
      title: document.title,
      inputs: inputs.length,
      questions: questions.map(q => ({
        n: q.n, type: q.type, hint: q.hint,
        opts: q.options.length, inputs: q.inputEls.length,
        bank: q.bank ? q.bank.length : 0,
        letterMode: !!q.letterMode,
        passageLen: q.passage ? q.passage.length : 0,
        plain: q.plain.slice(0, 160),
      })),
      textSample: sample,
      audioLog: audioLog.slice(-12).map(e => ({
        url: redactUrl(e.url).slice(0, 200), how: e.how, seen: fmtTime(e.seen),
        plays: e.plays.map(fmtTime), dur: Math.round(e.dur || 0), size: e.size || 0,
        transcribed: state.transcripts.has(e.url),
      })),
      screen: {
        at: fmtTime(state.screenAt),
        used: (state.screenAudio || []).map(redactUrl),
        how: state.lastHow,
        override: state.audioOverride ? { sig: state.audioOverride.sig, urls: state.audioOverride.urls.map(redactUrl) } : null,
      },
      pick: (function(){ try { const p = screenSegments(); return { how: p.how, urls: (p.urls || []).map(redactUrl) }; } catch(e) { return String(e); } })(),
      lastAsrDebug: state.lastAsrDebug ? Object.assign({}, state.lastAsrDebug, state.lastAsrDebug.url ? { url: redactUrl(state.lastAsrDebug.url) } : {}) : null,
    };
    const text = JSON.stringify(info, null, 2);
    console.log('[iTEST助手] 诊断\n' + text);
    navigator.clipboard.writeText(text).then(
      () => toast('诊断信息已复制，可直接贴给开发者', 3000),
      () => toast('诊断已输出到控制台（F12）', 3000)
    );
  }

  /* =====================================================================
   * 7. 启动
   * ===================================================================== */

  // 只在真正的作答页自动提取，避免把列表页 / 报告页当成题目
  function isAnswerPage() {
    return /\/answer\//i.test(location.pathname);
  }

  function isReportPage() {
    try {
      if (/\/exam\/paper\//.test(location.pathname)) return true;
      return document.body ? document.body.innerText.indexOf('参考答案') >= 0 : false;
    } catch (e) { return false; }
  }

  // 页面内容指纹：iTest 换题是原地改文本节点，不触发 childList，
  // 所以靠「文本变了没有」来判断，比监听 DOM 事件可靠
  let lastSig = '';
  function pageSig() {
    const t = document.body ? document.body.textContent : '';
    // 必须哈希全文：题干往往在页面靠后的位置，只取前几百字符会漏掉换题的改动
    let h = 0;
    for (let i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) | 0;
    return h + ':' + t.length;
  }

  // 认出题目就换成当前题；内容没变就不动，避免频繁重绘和重复请求
  function autoScan(force) {
    if (!ui || state.busy) return;
    if (!force && !isAnswerPage()) return;
    const sig = pageSig();
    if (!force && sig === lastSig) return;

    let found;
    try { found = parseQuestions().questions; } catch (e) { return; }
    if (!found.length) return;
    lastSig = sig;

    const same = found.length === state.current.length &&
      found.every((q, i) => stemKey(q) === stemKey(state.current[i]));
    if (same && state.current.length) return;

    doScan();
    if (!state.autoOpened) {
      state.autoOpened = true;
      togglePanel(true);
    }
    maybeAutoSolve();
  }

  function boot() {
    if (!document.body) return;
    if ($('#itest-vocab-helper-host')) { autoScan(); return; }

    // 面板无条件挂上：至少保证右下角有「词」按钮可点
    try { mountUI(); } catch (e) { console.error('[iTEST助手] 面板挂载失败', e); return; }

    if (isReportPage()) {
      state.autoOpened = true;
      togglePanel(true);
      setStatus('报告页：可收集参考答案');
    }

    autoScan();

    // iTest 是 SPA，题目在路由跳转后异步渲染，必须持续盯而不是只查一次。
    // 换题时文本被原地改写（characterData），事件不一定会来，所以定时轮询兜底。
    let pollFails = 0;
    setInterval(() => {
      if (!document.body) return;
      pollFails++;
      autoScan();
      if (pollFails > 28800) pollFails = 0;   // 只是防计数溢出，轮询常驻
    }, 1200);

    // 事件触发：能立刻响应就立刻响应（含文本节点改写）
    let moTimer = null;
    try {
      const mo = new MutationObserver(() => {
        if (moTimer) return;
        moTimer = setTimeout(() => { moTimer = null; autoScan(); }, 300);
      });
      mo.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['value', 'class', 'style'],
      });
    } catch (e) { /* 环境不支持则忽略 */ }
  }

  // SPA 路由变化后重新扫描（答案缓存放 action 侧，跨页保留但按题干指纹区分）
  let lastUrl = location.href;
  setInterval(() => {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      state.current = [];
      lastSig = '';
      state.autoOpened = false;
      setTimeout(boot, 800);
    }
  }, 1200);

  document.addEventListener('keydown', e => {
    if (e.altKey && (e.key === 'q' || e.key === 'Q')) {
      e.preventDefault();
      if (!ui) boot(); else togglePanel();
    }
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => { installAudioTracker(); setTimeout(boot, 700); });
  } else {
    installAudioTracker();
    setTimeout(boot, 700);
  }

  // 调试钩子：本地测试页用来验证提取逻辑
  if (typeof window !== 'undefined') {
    window.__ITEST_HELPER__ = { parseQuestions, flatten, similarity, lookupBank, harvestFromReport,
      audioLog, noteAudio, markScreen, screenSegments, cleanAsrText, stemKey, toBankLetter, redactUrl,
      listeningNum, extractMcqLetter };
  }
})();
