// ==UserScript==
// @name         iTEST 答题助手
// @namespace    https://github.com/itest-helper
// @version      2.0.2
// @description  iTEST 作答页提取题目（单词填空/选词填空/选择题/听力）并调用大模型给出答案，支持自动填入、自动翻页；听力可自动转写音频；答题自动入库
// @author       DSH
// @match        *://*.unipus.cn/*
// @match        *://itestcloud.unipus.cn/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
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

  const VERSION = '2.0.2';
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
    t.style.cssText = 'position:fixed;z-index:2147483647;left:50%;top:24px;transform:translateX(-50%);' +
      'background:#1f2937;color:#fff;padding:10px 18px;border-radius:8px;font:14px/1.5 system-ui,sans-serif;' +
      'box-shadow:0 6px 24px rgba(0,0,0,.28);opacity:0;transition:opacity .18s;pointer-events:none';
    document.body.appendChild(t);
    requestAnimationFrame(() => { t.style.opacity = '1'; });
    setTimeout(() => {
      t.style.opacity = '0';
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

  // 题号行：允许前面有几个非单词字符（间隔号、括号、零宽字符等）+
  const Q_START = /^[^\w]{0,3}(?:Question\s*)?(\d{1,3})\s*[.、．:：)）]\s*(.*)$/i;
  const OPTION = /^([A-D])\s*[.、．]?\s+(.+)$/;
  const SECTION = /^(Part\s+[IVX]+|Section\s+[A-Z]|Directions?\s*[:：]|【[^】]*】|第[一二三四五六七八九十]+部分)/i;
  // 作答页的导航 / 状态行。只在题干拼完之后从尾部剥掉，
  // 绝不在切分过程中丢弃行——那样会把题干本身也丢掉。
  const NOISE = /^(上一题|下一题|第一题|最后一题|返\s*回|结束训练|离开一下|答题卡|提交中|数据提交中|保存中|正在保存|保存成功|加载中|loading|\d{1,3}\s*\/\s*\d{1,3})[\s.．…·。]*$/i;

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
    let sectionLabel = '';
    let lastLabelN = 0;   // 页面上的「第三题」这类标签，用来兜底校正题号

    for (const line of lines) {
      // 「第三题」式的题号标签：记下来，供兜底编号使用
      const cnM = line.match(/^第([一二三四五六七八九十]+)题/);
      if (cnM) { lastLabelN = cnToInt(cnM[1]); continue; }

      // 章节标题：重置词库
      if (SECTION.test(line)) {
        const om = line.match(SECTION);
        sectionLabel = om ? om[0] : line;
        bank = [];
        cur = null;
        continue;
      }

      // 词库行（出现在题目之前）
      const wb = asWordBank(line);
      if (wb && !cur) { bank = wb.slice(); continue; }

      const qm = line.match(Q_START);
      if (qm) {
        const n = parseInt(qm[1], 10);
        // 题号必须递增，避免把句中 "2020." 之类当成题号
        const prev = questions.length ? questions[questions.length - 1].n : 0;
        if (n >= 1 && n <= 200 && n > prev) {
          cur = {
            n,

            stem: qm[2] || '',
            options: [],
            section: sectionLabel,
            bank: bank.slice(),
          };
          questions.push(cur);
          continue;
        }
      }

      if (!cur) continue;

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
      if (!stem) continue;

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

    // 兜底一：题号切分失败但有填空框 —— 按输入框锚定
    if (!out.length && inputs.length) {
      const fb = fallbackByInputs(inputs, lastLabelN);
      if (fb.length) return { questions: fb, inputs };
    }

    // 兜底二：选择题没有文本框，题号也常常是伪元素渲染的 —— 按单选框锚定
    if (!out.length) {
      const rb = fallbackByRadios();
      if (rb.length) return { questions: rb, inputs };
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
      if (!stem) continue;

      out.push({
        n: out.length + 1,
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
        if (t.length >= 20 && t.length <= 700) { picked = { box, t }; break; }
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
        n: nM ? parseInt(nM[1], 10) : (labelN || out.length + 1),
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
    '你是一名英语词汇测评的解题引擎。用户会给你从试卷上提取的题目 JSON。',
    '题型说明：',
    '1) form = 单词填空：括号里给出词根，需填入正确词形（时态、单复数、词性、比较级、派生等），只填一个词。',
    '2) bank = 选词填空：从 wordBank 中选词填入，必要时改变词形，同一个词最多用一次。',
    '3) fill = 无提示填空：根据句意填最合适的词。',
    '4) mcq = 词汇选择：只回选项字母 A/B/C/D。',
    '要求：结合完整句意和语法搭配判断，不要臆造；必须每题都给答案。',
    '只输出 JSON，不要 markdown 代码块，不要任何解释文字。',
    '输出格式：{"answers":[{"id":0,"a":"joyful","note":"形容词"}]}',
    'note 用不超过 8 个字的中文说明词性/依据。'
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

  function buildPayload(batch) {
    return batch.map((q, i) => {
      // 用批次内序号做 id：题号可能重复或缺失，不能拿来当主键
      const item = { id: i, type: q.type, stem: q.plain };
      if (q.hint) item.hint = q.hint;
      if (q.bank && q.bank.length) item.wordBank = q.bank;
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

    const body = JSON.stringify({
      model: cfg.model || 'deepseek-chat',
      temperature: 0,
      max_tokens: 2048,
      messages: [
        { role: 'system', content: SYS_PROMPT },
        { role: 'user', content: '题目：\n' + JSON.stringify(buildPayload(batch), null, 0) },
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
    const CHUNK = 10;
    const answers = new Map();
    for (let i = 0; i < list.length; i += CHUNK) {
      const batch = list.slice(i, i + CHUNK);
      if (onProgress) onProgress(i, list.length);
      const res = await askLLM(batch);
      for (const r of res) {
        const id = Number(r.id !== undefined ? r.id : r.n);
        const a = String(r.a !== undefined ? r.a : (r.answer || '')).trim();
        if (!Number.isNaN(id) && a) answers.set(id, { a, note: r.note || '' });
      }
      if (onProgress) onProgress(Math.min(i + CHUNK, list.length), list.length);
    }
    return answers;
  }
  /* #endregion SOLVER */

  /* =====================================================================
   * 3b. 听力：抓音频 → 转写 → 连选项一起交给大模型
   * ---------------------------------------------------------------------
   * CET 式听力只有选项，题干在录音里念，所以必须先有转写。
   * ===================================================================== */

  const ASR_PROMPT = [
    '你会收到一段听力录音的转写文本（包含正文，以及录音里念出来的题目），',
    '以及页面上只显示选项、没有题干的若干道选择题。',
    '请根据录音里念出的问题，为每道题选出正确选项。',
    '注意：题目顺序与录音中的提问顺序一致；选项字母 A/B/C/D 对应页面上的顺序。',
    '只输出 JSON，不要解释：{"answers":[{"n":1,"a":"B","note":"≤8字依据"}]}',
  ].join('\n');

  function collectAudioCandidates() {
    const here = location.href;
    const out = [];
    const push = (url, size, kind) => {
      if (!url || url === here || /^(javascript|about):/i.test(url)) return;
      if (/\.(js|css|png|jpe?g|gif|svg|woff2?|ttf|ico)(\?|$)/i.test(url)) return;
      if (out.some(o => o.url === url)) return;
      out.push({ url, size: size || 0, kind });
    };

    // 1) audio / video 元素（注意空 src 会解析成当前页，要排掉）
    try {
      for (const el of document.querySelectorAll('audio, video')) {
        [el.currentSrc, el.src].forEach(s => push(s, 0, 'element'));
        [...el.querySelectorAll('source')].forEach(s => push(s.src, 0, 'source'));
      }
    } catch (e) { /* ignore */ }

    // 2) 网络资源：按体积优先挑媒体
    try {
      const ents = performance.getEntriesByType('resource');
      for (const e of ents) {
        const n = e.name || '';
        const sz = e.decodedBodySize || e.transferSize || 0;
        if (/\.(mp3|m4a|aac|wav|ogg|flac|mp4)(\?|$)/i.test(n) || e.initiatorType === 'audio' || e.initiatorType === 'video') {
          push(n, sz, 'resource:' + e.initiatorType);
        }
      }
      // 没有明显媒体时，挑体积最大的非静态资源（很多站点音频地址不带后缀）
      const others = ents.filter(e => (e.decodedBodySize || 0) > 150000);
      others.sort((a, b) => (b.decodedBodySize || 0) - (a.decodedBodySize || 0));
      others.slice(0, 3).forEach(e => push(e.name, e.decodedBodySize, 'big:' + e.initiatorType));
    } catch (e) { /* ignore */ }

    out.sort((a, b) => b.size - a.size);
    return out;
  }

  // 按题序取音频：页面上的 <audio> 常常给不出当前段落（空 src 或复用同一个 blob），
  // 所以在候选的 http 音频里按加载顺序依次取，每换一屏题推进一段。
  function pickAudioFor(sig) {
    const list = collectAudioCandidates();
    const media = list.filter(c => /^https?:/i.test(c.url));

    // 元素地址如果变了，说明它确实切了段落，优先用它
    const el = list.find(c => c.kind === 'element' || c.kind === 'source');
    if (el && el.url !== state.lastAudioSrc) {
      state.lastAudioSrc = el.url;
      return el.url;
    }
    if (!media.length) return el ? el.url : '';

    if (state.audioSig !== sig) {
      state.audioSig = sig;
      state.audioCursor = (state.audioCursor + 1) % media.length;
    }
    const picked = media[state.audioCursor] || media[0];
    state.lastAudioSrc = picked.url;
    return picked.url;
  }

  function findAudioSource() {
    const list = collectAudioCandidates();
    const el = list.find(c => c.kind === 'element' || c.kind === 'source');
    if (el) return el.url;
    return list.length ? list[0].url : '';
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
    if (/\.(ogg)(\?|$)/i.test(url)) return { type: 'audio/ogg', ext: 'ogg' };
    return { type: 'audio/mpeg', ext: 'mp3' };
  }

  async function transcribeAudio(url) {
    if (!cfg.asrKey) throw new Error('未配置语音转写 Key（设置里填 SiliconFlow Key）');

    let body;
    if (/^blob:/i.test(url)) {
      // blob: 地址 GM_xmlhttpRequest 处理不了，得在页面里 fetch
      const r = await fetch(url);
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
    if (hex.startsWith('494433') || hex.startsWith('fffb') || hex.startsWith('fff3') || hex.startsWith('fffa')) {
      mime = { type: 'audio/mpeg', ext: 'mp3' };
    } else if (hex.indexOf('66747970') >= 0) {
      mime = { type: 'audio/mp4', ext: 'm4a' };
    } else if (hex.startsWith('52494646')) {
      mime = { type: 'audio/wav', ext: 'wav' };
    } else if (hex.startsWith('4f676753')) {
      mime = { type: 'audio/ogg', ext: 'ogg' };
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

    const fd = new FormData();
    fd.append('file', new Blob([body], { type: mime.type }), 'audio.' + mime.ext);
    fd.append('model', cfg.asrModel || 'FunAudioLLM/SenseVoiceSmall');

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
    return String(j.text || '').trim();
  }

  // 页面上只有选项、没有题干 → 听力模式
  function isListeningQ(q) {
    return q && q.type === 'mcq' && q.options.length >= 2 && (!q.plain || q.plain.replace(/[\d.、．\s]/g, '').length < 3);
  }

  // 一屏可能对应多段音频（正文 / 提问是分开的 mp3，短的只有一两句），
  // 所以从游标开始连试几段，取「最长」的那段当正文。
  async function transcribeForScreen(qsig) {
    const all = collectAudioCandidates();
    if (!all.length) throw new Error('没找到音频：先点页面上的「开始听力考试」，或点「转写 → 重新抓取音频」');

    const media = all.filter(c => /^https?:/i.test(c.url)).map(c => c.url);
    if (!media.length) {
      const el = all.find(c => c.kind === 'element' || c.kind === 'source');
      if (!el) throw new Error('没找到音频：先点页面上的「开始听力考试」，或点「转写 → 重新抓取音频」');
      const key = el.url + '#' + qsig;
      let tx = state.transcripts.get(key);
      if (!tx) { tx = await transcribeAudio(el.url); state.transcripts.set(key, tx); }
      return { text: tx, idx: 0 };
    }

    if (state.audioSig !== qsig) {
      state.audioSig = qsig;
      state.audioCursor = ((state.audioCursor + 1) % media.length + media.length) % media.length;
    }

    const start = ((state.audioCursor % media.length) + media.length) % media.length;
    const tries = Math.min(3, media.length);
    let best = null;

    for (let k = 0; k < tries; k++) {
      const idx = (start + k) % media.length;
      const url = media[idx];
      const key = url + '#' + qsig;
      let tx = state.transcripts.get(key);
      if (!tx) {
        setStatus(`下载并转写音频…（${k + 1}/${tries}）`);
        try { tx = await transcribeAudio(url); } catch (e) { if (k === 0) throw e; continue; }
        if (!tx) continue;
        state.transcripts.set(key, tx);
      }
      if (!best || tx.length > best.text.length) best = { text: tx, url, idx, key };
      if (tx.length >= 120) break;      // 像一整段了就收手
    }

    if (!best) throw new Error('这几段音频都转写失败');
    state.audioCursor = best.idx;
    state.lastAudioSrc = best.url;
    return best;
  }

  async function askListening(transcript, list) {
    const items = list.map((q, i) => {
      const n = (q.plain.match(/(\d{1,3})/) || [])[1] || String(i + 1);
      return { n: Number(n), options: q.options.map(o => `${o.letter}. ${o.text}`) };
    });

    const body = JSON.stringify({
      model: cfg.model || 'deepseek-chat',
      temperature: 0,
      max_tokens: 2048,
      messages: [
        { role: 'system', content: ASR_PROMPT },
        {
          role: 'user',
          content: '【录音转写】\n' + transcript.slice(0, 12000) +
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
    return arr.map(r => ({ n: Number(r.n), a: String(r.a || '').trim().toUpperCase().charAt(0), note: r.note || '' }));
  }


  /* =====================================================================
   * 4. 把答案写回页面
   * ===================================================================== */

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
      const word = ans.a.replace(/^["“]|["”]$/g, '').trim();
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
  .wrap { position: fixed; right: 16px; bottom: 16px; z-index: 2147483646;
    font: 13px/1.55 -apple-system, "Segoe UI", "Microsoft YaHei", system-ui, sans-serif;
    color: #111827; }
  .fab { width: 46px; height: 46px; border-radius: 50%; border: none; cursor: pointer;
    background: linear-gradient(135deg,#2563eb,#7c3aed); color: #fff; font-size: 19px; font-weight: 700;
    box-shadow: 0 8px 22px rgba(37,99,235,.42); display: none; }
  .panel { width: 460px; max-height: 76vh; background: #fff; border-radius: 12px;
    box-shadow: 0 16px 48px rgba(15,23,42,.26); border: 1px solid #e5e7eb;
    display: flex; flex-direction: column; overflow: hidden; }
  .panel.hide { display: none; }
  .hdr { display: flex; align-items: center; gap: 8px; padding: 10px 12px;
    background: linear-gradient(135deg,#2563eb,#7c3aed); color: #fff; }
  .hdr .t { font-weight: 600; font-size: 13px; flex: 1; }
  .hdr button { background: rgba(255,255,255,.18); border: none; color: #fff; cursor: pointer;
    border-radius: 6px; padding: 3px 8px; font-size: 12px; }
  .hdr button:hover { background: rgba(255,255,255,.3); }
  .body { padding: 10px 12px; overflow-y: auto; flex: 1; }
  .row { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 8px; }
  button.act { border: 1px solid #d1d5db; background: #fff; color: #111827; border-radius: 7px;
    padding: 5px 10px; cursor: pointer; font-size: 12px; }
  button.act:hover { background: #f3f4f6; }
  button.act.primary { background: #2563eb; border-color: #2563eb; color: #fff; }
  button.act.on { background: #059669; border-color: #059669; color: #fff; }
  button.act.primary:hover { background: #1d4ed8; }
  button.act:disabled { opacity: .5; cursor: not-allowed; }
  .stat { font-size: 12px; color: #6b7280; margin: 2px 0 8px; }
  .q { border: 1px solid #e5e7eb; border-radius: 9px; padding: 8px 10px; margin-bottom: 8px;
    background: #fafafa; }
  .q .qt { font-size: 12px; color: #6b7280; display: flex; gap: 6px; align-items: center;
    margin-bottom: 4px; }
  .q .tag { background: #eef2ff; color: #4338ca; border-radius: 4px; padding: 0 5px; font-size: 11px; }
  .q .stem { color: #1f2937; word-break: break-word; }
  .q .ans { margin-top: 5px; font-weight: 600; color: #047857; word-break: break-word; }
  .q .note { color: #6b7280; font-weight: 400; font-size: 12px; margin-left: 6px; }
  .q .src { color: #9ca3af; font-size: 11px; margin-left: 6px; font-weight: 400; }
  .q.err .ans { color: #b91c1c; }
  .ftr { border-top: 1px solid #f3f4f6; padding: 7px 12px; display: flex; gap: 6px;
    align-items: center; font-size: 12px; color: #6b7280; }
  .ftr .sp { flex: 1; }
  .cfg label { display: block; font-size: 12px; color: #6b7280; margin: 8px 0 3px; }
  .cfg input[type=text], .cfg input[type=password] { width: 100%; box-sizing: border-box;
    border: 1px solid #d1d5db; border-radius: 6px; padding: 6px 8px; font-size: 12px; }
  .cfg .chk { display: flex; align-items: center; gap: 6px; margin-top: 10px; }
  .cfg .chk label { margin: 0; color: #374151; }
  .empty { color: #9ca3af; text-align: center; padding: 18px 0; font-size: 12px; }
  `;

  let ui = null;       // { host, root, panel, bodyEl, ... }
  let state = {
    current: [],        // 当前屏幕上的题目（换题直接替换，不累积，也不依赖题号）
    answers: new Map(), // key: 题干指纹 → { a, note }
    transcripts: new Map(), // key: 音频地址 → 转写文本
    lastAsrDebug: null,
    lastAdvancedKey: '',
    audioCursor: -1,
    audioSig: '',
    lastAudioSrc: '',
    nextTimer: null,
    busy: false,
    view: 'main',
    autoOpened: false,
  };

  // 题干指纹：按内容缓存答案，同一道题再看一次能直接出答案，跟题号无关
  function stemKey(q) {
    if (!q || !q.plain) return '';
    return q.plain.toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 160);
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
    fab.textContent = '词';
    fab.title = 'iTEST 词汇助手（Alt+Q）';
    const panel = document.createElement('div');
    panel.className = 'panel hide';

    panel.innerHTML = `
      <div class="hdr">
        <span class="t">iTEST 词汇助手 v${VERSION}</span>
        <button data-act="min" title="收起">—</button>
      </div>
      <div class="body"></div>
      <div class="ftr">
        <span class="status">就绪</span>
        <span class="sp"></span>
        <button class="act" data-act="cfg">设置</button>
        <button class="act" data-act="bank">题库</button>
        <button class="act" data-act="transcript">转写</button>
        <button class="act" data-act="diag">诊断</button>
      </div>`;

    wrap.appendChild(fab);
    wrap.appendChild(panel);
    root.appendChild(wrap);

    ui = { host, root, panel, fab, bodyEl: panel.querySelector('.body'), statusEl: panel.querySelector('.status') };
    fab.addEventListener('click', () => togglePanel(true));
    panel.addEventListener('click', onPanelClick);

    // 先只露「词」按钮，识别到题目（或报告页）再自动展开
    togglePanel(false);
    render();
    return ui;
  }

  function togglePanel(show) {
    if (!ui) return;
    if (show === undefined) show = ui.panel.classList.contains('hide');
    ui.panel.classList.toggle('hide', !show);
    ui.fab.style.display = show ? 'none' : 'block';
  }

  function setStatus(s) { if (ui) ui.statusEl.textContent = s; }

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
      resetAudioCache();
      toast('已清空音频缓存，重新抓取并转写…', 2500);
      state.view = 'main';
      render();
      return doSolve(true);
    }
    if (act === 'nextaudio') {
      const qsig = state.current.map(stemKey).join(',');
      const media = collectAudioCandidates().filter(c => /^https?:/i.test(c.url)).length || 1;
      state.audioSig = qsig;                                   // 锁住，别再自动推进
      state.audioCursor = ((state.audioCursor + 1) % media + media) % media;
      state.view = 'main';
      render();
      return doSolve(true);
    }
    if (act === 'copytrans') {
      const text = [...state.transcripts.values()].join('\n\n----\n\n');
      if (!text) return toast('还没有转写', 2000);
      navigator.clipboard.writeText(text).then(() => toast('转写已复制'), () => toast('复制失败'));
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

  const TYPE_LABEL = { form: '单词填空', bank: '选词填空', mcq: '词汇选择', fill: '填空' };

  function render() {
    if (!ui) return;
    const b = ui.bodyEl;

    if (state.view === 'cfg') { b.innerHTML = renderCfg(); return; }
    if (state.view === 'bank') { b.innerHTML = renderBank(); return; }
    if (state.view === 'transcript') { b.innerHTML = renderTranscript(); return; }

    const qs = state.current;
    const answered = qs.filter(q => state.answers.has(stemKey(q))).length;
    const autoOn = cfg.autoFill && cfg.autoNext;

    let html = `
      <div class="row">
        <button class="act primary" data-act="scan">扫描题目</button>
        <button class="act primary" data-act="solve" ${qs.length ? '' : 'disabled'}>AI 作答</button>
        <button class="act" data-act="fill" ${answered ? '' : 'disabled'}>填入页面</button>
        <button class="act" data-act="next">下一题</button>
        <button class="act ${autoOn ? 'on' : ''}" data-act="auto" title="自动：出答案→填入→下一题">自动：${autoOn ? '开' : '关'}</button>
        <button class="act" data-act="copy" ${qs.length ? '' : 'disabled'}>复制</button>
      </div>
      <div class="stat">当前屏幕 <b>${qs.length}</b> 题${answered ? `，已出答案` : ''}${state.answers.size ? `（累计 ${state.answers.size} 题）` : ''}</div>`;

    if (!qs.length) {
      html += `<div class="empty">还没有题目。<br>请在 iTEST 的作答页面点「扫描题目」。</div>`;
    } else {
      html += qs.map(q => {
        const a = state.answers.get(stemKey(q));
        const tag = TYPE_LABEL[q.type] || q.type;
        return `<div class="q">
          <div class="qt"><span class="tag">${esc(tag)}</span></div>
          <div class="stem">${esc(q.plain)}</div>
          ${q.options.length ? `<div class="stem" style="color:#4b5563;margin-top:4px">${q.options.map(o => `${o.letter}. ${esc(o.text)}`).join('　')}</div>` : ''}
          ${a ? `<div class="ans">→ ${esc(a.a)}${a.note ? `<span class="note">${esc(a.note)}</span>` : ''}</div>`
              : `<div class="ans" style="color:#9ca3af;font-weight:400">（待作答）</div>`}
        </div>`;
      }).join('');
    }

    b.innerHTML = html;
  }

  function renderCfg() {
    return `<div class="cfg">
      <div class="row"><button class="act" data-act="cfg">← 返回</button></div>
      <label>API 地址</label>
      <input type="text" id="cfg-base" value="${esc(cfg.apiBase)}" placeholder="https://api.deepseek.com">
      <label>模型</label>
      <input type="text" id="cfg-model" value="${esc(cfg.model)}" placeholder="deepseek-chat">
      <label>API Key</label>
      <input type="password" id="cfg-key" value="${esc(cfg.apiKey)}" placeholder="sk-...">
      <div class="chk"><input type="checkbox" id="cfg-solve" ${cfg.autoSolve ? 'checked' : ''}><label for="cfg-solve">换题后自动出答案</label></div>
      <div class="chk"><input type="checkbox" id="cfg-fill" ${cfg.autoFill ? 'checked' : ''}><label for="cfg-fill">拿到答案后自动填入页面</label></div>
      <div class="chk"><input type="checkbox" id="cfg-next" ${cfg.autoNext ? 'checked' : ''}><label for="cfg-next">填入后自动跳到下一题</label></div>

      <div style="border-top:1px solid #e5e7eb;margin:12px 0 4px"></div>
      <div class="stat" style="margin:0 0 4px"><b>听力转写</b>（听力题只有选项、题干在录音里，必须转写）</div>
      <label>转写 API 地址</label>
      <input type="text" id="cfg-asrbase" value="${esc(cfg.asrBase)}" placeholder="https://api.siliconflow.cn/v1">
      <label>转写模型</label>
      <input type="text" id="cfg-asrmodel" value="${esc(cfg.asrModel)}" placeholder="FunAudioLLM/SenseVoiceSmall">
      <label>转写 Key</label>
      <input type="password" id="cfg-asrkey" value="${esc(cfg.asrKey)}" placeholder="在 siliconflow.cn 控制台创建">

      <div class="row" style="margin-top:12px"><button class="act primary" data-act="savecfg">保存</button></div>
      <div class="stat" style="margin-top:10px">上面三栏是对话模型，下面三栏是听力转写，两者可以是不同厂商，都走 OpenAI 兼容协议。</div>
    </div>`;
  }

  function renderBank() {
    const bank = loadBank();
    return `<div class="cfg">
      <div class="row"><button class="act" data-act="bank">← 返回</button></div>
      <div class="stat">本地题库：<b>${bank.length}</b> 条</div>
      <div class="row">
        <button class="act primary" data-act="harvest">从本页收集参考答案</button>
        <button class="act" data-act="clearbank">清空</button>
      </div>
      <div class="stat">在「已结束训练 → 查看答题」的成绩报告页点收集，以后同类题可离线命中，不花 token。</div>
      <div class="stat" style="max-height:320px;overflow:auto;color:#374151">
        ${bank.slice(-40).reverse().map(e => `<div style="border-bottom:1px solid #f3f4f6;padding:4px 0">
          <span style="color:#047857;font-weight:600">${esc(e.answer)}</span>
          <span style="color:#9ca3af">· ${esc((e.stem || '').slice(0, 70))}</span></div>`).join('') || '<div class="empty">暂无</div>'}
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
    render();
    setStatus(`当前屏幕：${questions.length} 题`);
  }

  // 当前这题还没有答案、且开了自动作答时，自动请求一次
  function maybeAutoSolve() {
    if (!cfg.autoSolve || state.busy) return;
    // fill 是通过兜底猜出来的题，信息不足，别自动花钱
    const trusted = q => q.type === 'form' || q.type === 'bank' || q.type === 'mcq';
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
      const hit = lookupBank(q, bank);
      if (hit) state.answers.set(stemKey(q), { a: hit, note: '题库命中' });
      else todo.push(q);
    }
    render();

    try {
      if (todo.length) {
        const res = await solveAll(todo, (done, total) => setStatus(`作答中… ${done}/${total}`));
        // solveAll 的 key 是批次内序号
        for (let i = 0; i < todo.length; i++) {
          const ans = res.get(i);
          if (ans) state.answers.set(stemKey(todo[i]), ans);
        }
      }
      const savedN = autoSaveToBank();
      if (savedN) toast(`已自动入库 +${savedN} 题`, 1800);

      const missing = state.current.filter(q => !state.answers.has(stemKey(q)));
      setStatus(missing.length ? `完成，${missing.length} 题无答案` : '当前题目已出答案');
      render();
      if (cfg.autoFill) doFill();
      scheduleNext();
    } catch (err) {
      console.error('[iTEST助手]', err);
      setStatus('出错');
      toast('作答失败：' + err.message, 4000);
    } finally {
      state.busy = false;
    }
  }

  async function doSolveListening(force) {
    if (!cfg.asrKey) { state.view = 'cfg'; render(); return toast('先在设置里填语音转写 Key', 4000); }

    if (force) state.current.forEach(q => state.answers.delete(stemKey(q)));
    if (state.current.every(q => state.answers.has(stemKey(q)))) return;

    // 当前这一屏的题目指纹：既做缓存键，也用来决定该取第几段音频
    const qsig = state.current.map(stemKey).join(',');

    state.busy = true;
    try {
      const got = await transcribeForScreen(qsig);
      const text = got.text;

      setStatus('听力作答中…');
      const list = await askListening(text, state.current);
      const byN = new Map(list.map(r => [r.n, r]));

      state.current.forEach((q, i) => {
        const m = q.plain.match(/(\d{1,3})/);
        const ans = byN.get(Number(m ? m[1] : 0)) || list[i] || null;
        if (ans) state.answers.set(stemKey(q), { a: ans.a, note: ans.note || '听力' });
      });

      const savedN = autoSaveToBank();
      if (savedN) toast(`已自动入库 +${savedN} 题`, 1800);

      const missing = state.current.filter(q => !state.answers.has(stemKey(q)));
      setStatus(missing.length ? `完成，${missing.length} 题无答案` : '当前题目已出答案（依据转写）');
      render();
      if (cfg.autoFill) doFill();
      scheduleNext();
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
      if (fillOne(q, a)) ok++; else fail++;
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
    else { doFill(); scheduleNext(); }
  }

  // 清空所有音频相关的状态与转写缓存，下次作答会重新扫描候选、重新下载转写
  function resetAudioCache() {
    state.audioCursor = -1;
    state.audioSig = '';
    state.lastAudioSrc = '';
    state.audioRanked = null;
    if (state.audioUsed) state.audioUsed = new Set();
    state.audioOverride = null;
    state.transcripts.clear();
    lastSig = '';
  }

  function renderTranscript() {
    const list = [...state.transcripts.entries()];
    const head = `<div class="row">
        <button class="act" data-act="transcript">← 返回</button>
        <button class="act" data-act="reaudio">重新抓取音频</button>
        <button class="act" data-act="nextaudio">换一段音频重算</button>
        <button class="act" data-act="copytrans" ${list.length ? '' : 'disabled'}>复制全部</button>
      </div>`;

    if (!list.length) {
      return `<div class="cfg">${head}
        <div class="empty">还没有转写。<br>听力题点「AI 作答」时会自动把当前音频转成文字。</div>
      </div>`;
    }

    return `<div class="cfg">${head}
      <div class="stat">已转写 <b>${list.length}</b> 段音频</div>
      ${list.map(([url, text], i) => `
        <div class="stat" style="color:#9ca3af;word-break:break-all;margin-top:8px">音频 ${i + 1}：${esc(String(url).split("#")[0].slice(0, 90))}</div>
        <div style="white-space:pre-wrap;font-size:12px;line-height:1.65;color:#1f2937;border:1px solid #e5e7eb;border-radius:8px;padding:8px;margin:4px 0 10px;max-height:220px;overflow:auto">${esc(text)}</div>`).join('')}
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

  function doDiagnose() {
    const { questions, inputs } = parseQuestions();
    let sample = '';
    try {
      sample = flatten(document.body).text
        .split('\n').map(s => s.trim()).filter(Boolean).slice(0, 25).join('\n');
    } catch (e) { sample = '（扁平化失败：' + e.message + '）'; }
    const info = {
      url: location.href,
      title: document.title,
      inputs: inputs.length,
      questions: questions.map(q => ({
        n: q.n, type: q.type, hint: q.hint,
        opts: q.options.length, inputs: q.inputEls.length,
        plain: q.plain.slice(0, 160),
      })),
      textSample: sample,
      audio: (function(){ try { return findAudioSource(); } catch(e) { return ''; } })(),
      audioCandidates: (function(){ try { return collectAudioCandidates().slice(0, 8); } catch(e) { return []; } })(),
      lastAsrDebug: state.lastAsrDebug || null,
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
    document.addEventListener('DOMContentLoaded', () => setTimeout(boot, 700));
  } else {
    setTimeout(boot, 700);
  }

  // 调试钩子：本地测试页用来验证提取逻辑
  if (typeof window !== 'undefined') {
    window.__ITEST_HELPER__ = { parseQuestions, flatten, similarity, lookupBank, harvestFromReport };
  }
})();
