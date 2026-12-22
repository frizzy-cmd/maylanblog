/*!
- maylanblog (https://github.com/frizzy-cmd/maylanblog)
- Copyright 2026 Maylan
- Licensed under Apache-2.0
 */

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const BLOG_MAX_BODY = 30000;
const MAX_FAILS = 6;
const LOCK_MS = 2 * 60 * 1000;
const FAIL_WINDOW = 10 * 60 * 1000;

let blogReady = false;
let failTblReady = false;

const NAV_LINKS = [
    { label: 'MAIN WEBSITE', href: 'https://maylan.teaa.workers.dev' },
    { label: 'GITHUB', href: 'https://github.com/frizzy-cmd' },
    { label: 'DISCORD', href: 'https://discordapp.com/users/946316462182789130' },
    { label: 'TIKTOK', href: 'https://www.tiktok.com/@maylan.html' },
    { label: 'SOURCE CODE', href: 'https://github.com/frizzy-cmd/maylanblog' }
];

const META_RE = /^<!--maylanblog-meta:(\{[^\n]*\})-->\n?/;
const ALIGN_TAG_RE = /^!\[(left|center|right)\]\s*/i;

export async function onRequest(context) {
    const { request, env, next } = context;
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    const db = env.DB;

    const corsHeaders = {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Admin-Key',
        'Content-Type': 'application/json'
    };

    if (method === 'OPTIONS') {
        return new Response(null, { headers: corsHeaders });
    }

    const clientIP = request.headers.get('cf-connecting-ip') || '127.0.0.1';
    const ipHash = await hashIP(clientIP, env.IP_SALT);

    if (path.startsWith('/api/blog/admin/')) {
        return blogAdminApi(request, env, url, ipHash, corsHeaders);
    }

    if (method === 'GET' && db && (path === '/rss.xml' || path === '/feed.xml')) {
        return renderRss(db, url);
    }

    if (method === 'GET' && db && (path === '/' || path === '/index.html' || path.startsWith('/post/'))) {
        const res = await renderBlog(db, url);
        if (res) return res;
    }

    if (method === 'GET' && path === '/robots.txt') {
        return renderRobots(url);
    }

    if (method === 'GET' && db && path === '/sitemap.xml') {
        return renderSitemap(db, url);
    }

    if (method === 'GET' && path === '/.well-known/security.txt') {
        return renderSecurityTxt(url);
    }
    
    if (method === 'GET' && path === '/.well-known/discord') {
        return new Response('dh=a960da8f3408f7b33bec04eff0d0b7af83cd69e8\n', {
            headers: {
                'Content-Type': 'text/plain; charset=utf-8',
                'Cache-Control': 'public, max-age=3600'
            }
        });
    }

    if (next) return next();
    return new Response('Not Found', { status: 404 });
}

function parseMeta(raw) {
    const src = String(raw || '');
    const m = src.match(META_RE);
    let meta = { align: 'left', dateMode: 'date' };
    if (!m) return { meta, body: src };
    try {
        const parsed = JSON.parse(m[1]);
        if (parsed.align === 'center' || parsed.align === 'right' || parsed.align === 'left') meta.align = parsed.align;
        if (parsed.dateMode === 'both' || parsed.dateMode === 'date' || parsed.dateMode === 'time' || parsed.dateMode === 'none') {
            meta.dateMode = parsed.dateMode;
        }
    } catch (e) { }
    return { meta, body: src.slice(m[0].length) };
} 

function renderRobots(url) {
    const body = [
        'User-agent: *',
        'Allow: /',
        'Disallow: /api/',
        `Sitemap: ${url.origin}/sitemap.xml`,
        ''
    ].join('\n');

    return new Response(body, {
        headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'public, max-age=3600'
        }
    });
}

async function renderSitemap(db, url) {
    await ensureBlogTable(db);
    const rows = await db.prepare(
        `SELECT slug, updated_at, published_at
         FROM blog_posts WHERE status = 'published' ORDER BY published_at DESC LIMIT 500`
    ).all();
    const list = rows.results || [];

    const urls = [
        `  <url><loc>${escXml(url.origin + '/')}</loc></url>`,
        ...list.map((p) => {
            const ts = p.updated_at || p.published_at;
            const lastmod = ts ? `\n    <lastmod>${new Date(ts).toISOString()}</lastmod>` : '';
            return `  <url>\n    <loc>${escXml(`${url.origin}/post/${encodeURIComponent(p.slug)}`)}</loc>${lastmod}\n  </url>`;
        })
    ];

    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.join('\n')}
</urlset>`;

    return new Response(xml, {
        headers: {
            'Content-Type': 'application/xml; charset=utf-8',
            'Cache-Control': 'public, max-age=300'
        }
    });
}

function renderSecurityTxt(url) {
    const body = [
        `Contact: ${url.origin}/`,
        'Preferred-Languages: en',
        `Canonical: ${url.origin}/.well-known/security.txt`,
        ''
    ].join('\n');

    return new Response(body, {
        headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'public, max-age=3600'
        }
    });
}

function fmtStamp(ts, mode) {
    if (!ts || mode === 'none') return '';
    const d = new Date(ts);
    const datePart = d.toLocaleDateString('en-US', {
        year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC'
    });
    const timePart = d.toLocaleTimeString('en-US', {
        hour: '2-digit', minute: '2-digit', timeZone: 'UTC', hour12: false
    }) + ' UTC';
    if (mode === 'time') return timePart;
    if (mode === 'both') return datePart + ' · ' + timePart;
    return datePart;
}

function peelAlign(line) {
    const m = String(line || '').match(ALIGN_TAG_RE);
    if (!m) return { align: null, rest: line };
    return { align: m[1].toLowerCase(), rest: line.slice(m[0].length) };
}

function escHtml(s) {
    return String(s == null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function safeUrl(u) {
    return /^(https?:\/\/[^\s<>]+|\/(?!\/)[^\s<>]*)$/i.test(u) ? u : null;
}

function escXml(s) {
    return String(s == null ? '' : s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

async function renderRss(db, url) {
    await ensureBlogTable(db);
    const rows = await db.prepare(
        `SELECT slug, title, summary, body, author, published_at
		 FROM blog_posts WHERE status = 'published' ORDER BY published_at DESC LIMIT 30`
    ).all();
    const list = rows.results || [];

    const items = list.map((p) => {
        const pm = parseMeta(p.body);
        const link = `${url.origin}/post/${encodeURIComponent(p.slug)}`;
        const desc = p.summary || plainText(pm.body, 240);
        const pub = p.published_at ? new Date(p.published_at).toUTCString() : new Date().toUTCString();

        return `<item>
			<title>${escXml(p.title)}</title>
			<link>${escXml(link)}</link>
			<guid isPermaLink="true">${escXml(link)}</guid>
			<pubDate>${escXml(pub)}</pubDate>
			<author>${escXml(p.author || 'Maylan')}</author>
			<description>${escXml(desc)}</description>
		</item>`;
    }).join('\n');

    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
<channel>
	<title>maylanblog</title>
	<link>${escXml(url.origin + '/')}</link>
	<description>Posts from Maylan and friends.</description>
	<language>en</language>
	${items}
</channel>
</rss>`;

    return new Response(xml, {
        headers: {
            'Content-Type': 'application/rss+xml; charset=utf-8',
            'Cache-Control': 'public, max-age=300'
        }
    });
}

function plainText(md, n) {
    const clean = parseMeta(md).body;
    const t = String(clean || '')
        .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/^(#{1,3}|-#|-)\s+/gm, '')
        .replace(/[*_]{1,3}/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    return t.length > n ? t.slice(0, n).trim() + '…' : t;
}

function firstImage(md, origin) {
    const clean = parseMeta(md).body;
    const m = String(clean || '').match(/(?:!\[(left|center|right)\]\s*)?!\[[^\]]*\]\(([^)\s]+)\)/i);
    if (!m) return null;

    const raw = m[2];
    const safe = safeUrl(raw);
    if (!safe) return null;
    if (/^https?:\/\//i.test(safe)) return safe;
    if (/^\/(?!\/)/.test(safe)) return origin + safe;
    return null;
}

function mdInline(t) {
    const stash = [];
    const keep = (h) => '\u0000' + (stash.push(h) - 1) + '\u0000';
    let s = String(t || '').replace(/\u0000/g, '');

    s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (m, alt, u) => {
        const safe = safeUrl(u);
        if (!safe) return escHtml(m);
        return keep('<img src="' + safe + '" alt="' + escHtml(alt) + '" loading="lazy" referrerpolicy="no-referrer">');
    });

    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, txt, u) => {
        const safe = safeUrl(u);
        if (!safe) return escHtml(m);
        return keep('<a href="' + safe + '" target="_blank" rel="noopener nofollow">') + escHtml(txt) + keep('</a>');
    });

    s = escHtml(s);

    s = s.replace(/\*\*\*__(.+?)__\*\*\*/g, '<strong><em><u>$1</u></em></strong>')
        .replace(/\*\*__(.+?)__\*\*/g, '<strong><u>$1</u></strong>')
        .replace(/\*__(.+?)__\*/g, '<em><u>$1</u></em>')
        .replace(/__(.+?)__/g, '<u>$1</u>')
        .replace(/\*\*\*(.+?)\*\*\*/g, '<strong><em>$1</em></strong>')
        .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
        .replace(/\*(?!\s)(.+?)(?<!\s)\*/g, '<em>$1</em>');

    return s.replace(/\u0000(\d+)\u0000/g, (m, i) => stash[i]);
}

function renderMd(src) {
    const lines = String(parseMeta(src).body || '').replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    let para = [];
    let list = [];

    const flush = () => {
        if (para.length) {
            out.push('<p>' + para.map(mdInline).join('<br>') + '</p>');
            para = [];
        }
        if (list.length) {
            out.push('<ul>' + list.map((i) => '<li>' + mdInline(i) + '</li>').join('') + '</ul>');
            list = [];
        }
    };

    for (const line of lines) {
        let m;
        if (!line.trim()) { flush(); continue; }

        const al = peelAlign(line);
        const cls = al.align ? ' class="align-' + al.align + '"' : '';
        const bodyLine = al.rest;

        const imgMatch = bodyLine.match(/^!\[([^\]]*)\]\(([^)\s]+)\)$/);
        if (imgMatch && al.align) {
            flush();
            const u = safeUrl(imgMatch[2]);
            if (u) {
                out.push('<div class="align-' + al.align + '"><img src="' + u + '" alt="' + escHtml(imgMatch[1]) + '" loading="lazy" referrerpolicy="no-referrer"></div>');
                continue;
            }
        }

        if ((m = bodyLine.match(/^(#{1,3})\s+(.+)$/))) {
            flush();
            out.push('<h' + m[1].length + cls + '>' + mdInline(m[2]) + '</h' + m[1].length + '>');
        } else if ((m = bodyLine.match(/^-#\s+(.+)$/))) {
            flush();
            out.push('<small class="date' + (al.align ? ' align-' + al.align : '') + '">' + mdInline(m[1]) + '</small>');
        } else if (/^---+\s*$/.test(bodyLine)) {
            flush();
            out.push('<hr>');
        } else if ((m = bodyLine.match(/^-\s+(.+)$/))) {
            if (para.length) flush();
            list.push(m[1]);
        } else if (al.align) {
            flush();
            out.push('<div class="align-' + al.align + '">' + mdInline(bodyLine) + '</div>');
        } else {
            if (list.length) flush();
            para.push(bodyLine);
        }
    }

    flush();
    return out.join('\n');
}

function shell(url, o) {
    const img = o.image || 'https://pfp.teaa.workers.dev';
    const favicon = 'https://pfp.teaa.workers.dev';
    const card = o.image ? 'summary_large_image' : 'summary';
    const navHtml = NAV_LINKS.map((item) => {
        return `<a class="nav-link" href="${escHtml(item.href)}" target="_blank" rel="noopener">${escHtml(item.label)}</a>`;
    }).join('\n');

    return `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8">
	<meta name="viewport" content="width=device-width, initial-scale=1">
	<meta name="theme-color" content="#3a3655">
    <link rel="icon" href="${favicon}">
    <link rel="apple-touch-icon" href="${favicon}">
    <link rel="alternate" type="application/rss+xml" title="maylanblog RSS" href="/rss.xml">
    <link rel="canonical" href="${escHtml(url.origin + url.pathname)}">
	<meta property="og:site_name" content="maylanblog">
	<meta property="og:title" content="${escHtml(o.title)}">
	<meta property="og:description" content="${escHtml(o.desc)}">
	<meta property="og:image" content="${escHtml(img)}">
	<meta property="og:url" content="${escHtml(url.origin + url.pathname)}">
	<meta name="twitter:card" content="${card}">
	<link rel="stylesheet" href="/static/css/styles.css">
	<title>${escHtml(o.title)} - maylanblog</title>
</head>
<body>
	<header class="topbar">
		<a class="brand" href="/">maylanblog</a>
		<nav class="nav-links">
			${navHtml}
		</nav>
	</header>
	<main class="page">
		<section class="blog">
			${o.content}
		</section>
	</main>
</body>
</html>`;
}

async function ensureBlogTable(db) {
    if (blogReady) return;
    await db.prepare(
        `CREATE TABLE IF NOT EXISTS blog_posts (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			slug TEXT NOT NULL UNIQUE,
			title TEXT NOT NULL,
			summary TEXT NOT NULL DEFAULT '',
			body TEXT NOT NULL DEFAULT '',
			author TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'draft',
			created_at INTEGER,
			updated_at INTEGER,
			published_at INTEGER
		)`
    ).run();
    blogReady = true;
}

function joinMetaLine(stamp, author) {
    if (stamp && author) return stamp + ' · ' + escHtml(author);
    return stamp || escHtml(author || '');
}

async function renderBlog(db, url) {
    try {
        await ensureBlogTable(db);
        const cleanPath = url.pathname.replace(/\/+$/, '');

        if (cleanPath === '' || cleanPath === '/index.html') {
            const rows = await db.prepare(
                `SELECT slug, title, summary, author, published_at, body
                FROM blog_posts WHERE status = 'published' ORDER BY published_at DESC LIMIT 100`
            ).all();
            const list = rows.results || [];
            const cards = list.map((r) => {
                const pm = parseMeta(r.body);
                const sum = r.summary || plainText(pm.body, 140);
                const hay = (r.title + ' ' + r.summary + ' ' + r.author + ' ' + plainText(pm.body, 400)).toLowerCase();
                const img = firstImage(pm.body, url.origin);
                const metaLine = joinMetaLine(fmtStamp(r.published_at, pm.meta.dateMode), r.author);
                return `<a class="entry align-${pm.meta.align}" href="/post/${escHtml(r.slug)}" data-s="${escHtml(hay)}">
					${img ? `<img src="${escHtml(img)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ''}
					<h2 style="margin:0 0 6px 0;">${escHtml(r.title)}</h2>
					${metaLine ? `<div class="date" style="margin:0 0 10px 0;">${metaLine}</div>` : ''}
					<div>${escHtml(sum)}</div>
				</a>`;
            }).join('\n');

            const content = `<h1>Updates</h1>
				<input id="q" class="search" type="search" placeholder="Search posts..">
				<div id="entries">${cards || '<p>No posts yet.</p>'}</div>
				<script>
					(function () {
						var q = document.getElementById('q');
						var els = Array.prototype.slice.call(document.querySelectorAll('#entries .entry'));
						if (!q) return;
						q.addEventListener('input', function () {
							var t = q.value.toLowerCase().trim();
							els.forEach(function (el) {
								el.style.display = (!t || el.getAttribute('data-s').indexOf(t) !== -1) ? '' : 'none';
							});
						});
					})();
				</script>`;

            return new Response(shell(url, { title: 'Updates', desc: 'Posts from Maylan and friends.', content }), {
                headers: { 'Content-Type': 'text/html; charset=utf-8' }
            });
        }

        const m = cleanPath.match(/^\/post\/([^/]+)$/);
        if (!m) return null;
        const slug = decodeURIComponent(m[1]).toLowerCase();
        if (!SLUG_RE.test(slug)) return null;

        const post = await db.prepare(
            `SELECT slug, title, summary, body, author, published_at FROM blog_posts WHERE slug = ? AND status = 'published'`
        ).bind(slug).first();
        if (!post) return null;

        const pm = parseMeta(post.body);
        const metaLine = joinMetaLine(fmtStamp(post.published_at, pm.meta.dateMode), post.author);

        const prev = await db.prepare(
            `SELECT slug, title FROM blog_posts WHERE status = 'published' AND published_at < ? ORDER BY published_at DESC LIMIT 1`
        ).bind(post.published_at || 0).first();
        const nextPost = await db.prepare(
            `SELECT slug, title FROM blog_posts WHERE status = 'published' AND published_at > ? ORDER BY published_at ASC LIMIT 1`
        ).bind(post.published_at || 0).first();

        const content = `<nav class="post-nav">
			<div>${prev ? `<a href="/post/${escHtml(prev.slug)}">&larr; Prev</a>` : ''}</div>
			<div><a href="/">All updates</a></div>
			<div>${nextPost ? `<a href="/post/${escHtml(nextPost.slug)}">Next &rarr;</a>` : ''}</div>
		</nav>
		<div class="align-${pm.meta.align}">
			<h1 style="margin:0;">${escHtml(post.title)}</h1>
			${metaLine ? `<div class="date" style="margin:6px 0 18px 0;">${metaLine}</div>` : ''}
		</div>
		<hr style="border:0;border-top:1px solid #3a3655;margin:0 0 24px 0;">
		<div class="post-body align-${pm.meta.align}">${renderMd(pm.body)}</div>`;

        return new Response(shell(url, {
            title: post.title,
            desc: post.summary || plainText(pm.body, 160),
            image: firstImage(pm.body, url.origin),
            content
        }), { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    } catch (e) {
        return null;
    }
}

function safeEq(a, b) {
    a = String(a || '');
    b = String(b || '');
    let diff = a.length ^ b.length;
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
        diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
    }
    return diff === 0;
}

async function hashIP(ip, salt) {
    const msg = new TextEncoder().encode(ip + (salt || '_SALT_KIP_FORUM'));
    const buf = await crypto.subtle.digest('SHA-256', msg);
    return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
}

async function lockGate(db, ipHash, good) {
    const now = Date.now();
    let row = null;
    try {
        if (!failTblReady && db) {
            await db.prepare(
                `CREATE TABLE IF NOT EXISTS login_fails (ip_hash TEXT PRIMARY KEY, fails INTEGER DEFAULT 0, locked_until INTEGER DEFAULT 0, last_try INTEGER DEFAULT 0)`
            ).run();
            failTblReady = true;
        }
        if (db) row = await db.prepare(`SELECT fails, locked_until, last_try FROM login_fails WHERE ip_hash = ?`).bind(ipHash).first();
    } catch (e) { }

    if (row && row.locked_until > now) {
        return { ok: false, locked: true, wait: Math.ceil((row.locked_until - now) / 1000) };
    }

    try {
        if (db) {
            if (good && row) {
                await db.prepare(`DELETE FROM login_fails WHERE ip_hash = ?`).bind(ipHash).run();
            } else if (!good) {
                let fails = (row && now - row.last_try < FAIL_WINDOW) ? row.fails + 1 : 1;
                let lockedUntil = 0;
                if (fails >= MAX_FAILS) { lockedUntil = now + LOCK_MS; fails = 0; }
                await db.prepare(`INSERT OR REPLACE INTO login_fails (ip_hash, fails, locked_until, last_try) VALUES (?, ?, ?, ?)`).bind(ipHash, fails, lockedUntil, now).run();
            }
        }
    } catch (e) { }
    return { ok: good, locked: false, wait: 0 };
}

async function checkBlog(env, ipHash, given) {
    const key = String(given || '').trim();
    let who = null;
    if (key) {
        if (env.ADMIN_SECRET && safeEq(key, env.ADMIN_SECRET.trim())) {
            who = { name: 'Maylan', admin: true };
        } else {
            let writers = {};
            try { writers = JSON.parse(env.BLOG_WRITERS || '{}'); } catch (e) { }
            for (const n of Object.keys(writers)) {
                if (safeEq(key, String(writers[n]).trim())) who = { name: n, admin: false };
            }
        }
    }
    const res = await lockGate(env.DB, ipHash, !!who);
    res.who = res.ok ? who : null;
    return res;
}

function authFail(auth, headers) {
    if (auth.locked) {
        return new Response(JSON.stringify({ error: 'Too many tries, wait ' + auth.wait + 's' }), {
            status: 429,
            headers: Object.assign({}, headers, { 'Retry-After': String(auth.wait) })
        });
    }
    return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers });
}

async function blogAdminApi(request, env, url, ipHash, headers) {
    const db = env.DB;
    const out = (obj, status) => new Response(JSON.stringify(obj), { status: status || 200, headers });
    const auth = await checkBlog(env, ipHash, request.headers.get('X-Admin-Key'));
    if (!auth.ok) return authFail(auth, headers);
    const me = auth.who;

    try {
        await ensureBlogTable(db);
        const path = url.pathname;
        const method = request.method;

        if (path === '/api/blog/admin/login' && method === 'POST') return out({ success: true, name: me.name, admin: me.admin });
        if (path === '/api/blog/admin/preview' && method === 'POST') {
            const b = await request.json();
            return out({ html: renderMd(String(b.body || '').slice(0, BLOG_MAX_BODY)) });
        }
        if (path === '/api/blog/admin/list' && method === 'GET') {
            const q = me.admin
                ? db.prepare(`SELECT id, slug, title, author, status, updated_at, published_at FROM blog_posts ORDER BY updated_at DESC LIMIT 200`)
                : db.prepare(`SELECT id, slug, title, author, status, updated_at, published_at FROM blog_posts WHERE author = ? ORDER BY updated_at DESC LIMIT 200`).bind(me.name);
            const rows = await q.all();
            return out({ posts: rows.results || [] });
        }
        if (path === '/api/blog/admin/post' && method === 'GET') {
            const id = parseInt(url.searchParams.get('id'), 10) || 0;
            const p = await db.prepare(`SELECT id, slug, title, summary, body, author, status FROM blog_posts WHERE id = ?`).bind(id).first();
            if (!p) return out({ error: 'Post not found!' }, 404);
            if (!me.admin && p.author !== me.name) return out({ error: 'Forbidden' }, 403);
            return out({ post: p });
        }
        if (path === '/api/blog/admin/save' && method === 'POST') {
            const b = await request.json();
            const title = String(b.title || '').trim();
            const slug = String(b.slug || '').trim().toLowerCase();
            const summary = String(b.summary || '').trim();
            const text = String(b.body || '').replace(/\r\n?/g, '\n');
            const status = b.status === 'published' ? 'published' : 'draft';
            const id = parseInt(b.id, 10) || 0;
            if (!title || !SLUG_RE.test(slug) || !text.trim()) return out({ error: 'Invalid post fields!' }, 400);
            const now = Date.now();
            if (id) {
                const old = await db.prepare(`SELECT id, author, published_at FROM blog_posts WHERE id = ?`).bind(id).first();
                if (!old) return out({ error: 'Not found' }, 404);
                if (!me.admin && old.author !== me.name) return out({ error: 'Forbidden' }, 403);
                await db.prepare(`UPDATE blog_posts SET slug=?, title=?, summary=?, body=?, status=?, updated_at=?, published_at=? WHERE id=?`)
                    .bind(slug, title, summary, text, status, now, status === 'published' ? (old.published_at || now) : old.published_at, id).run();
                return out({ success: true, id });
            }
            const r = await db.prepare(`INSERT INTO blog_posts (slug, title, summary, body, author, status, created_at, updated_at, published_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
                .bind(slug, title, summary, text, me.name, status, now, now, status === 'published' ? now : null).run();
            return out({ success: true, id: r.meta.last_row_id });
        }
        if (path === '/api/blog/admin/delete' && method === 'POST') {
            const b = await request.json();
            const id = parseInt(b.id, 10) || 0;
            const old = await db.prepare(`SELECT id, author FROM blog_posts WHERE id = ?`).bind(id).first();
            if (!old) return out({ error: 'Not found' }, 404);
            if (!me.admin && old.author !== me.name) return out({ error: 'Forbidden' }, 403);
            await db.prepare(`DELETE FROM blog_posts WHERE id = ?`).bind(id).run();
            return out({ success: true });
        }
        return out({ error: 'Endpoint Not Found' }, 404);
    } catch (e) {
        if (/UNIQUE/i.test(e.message)) return out({ error: 'That link is already used by another post!' }, 409);
        return out({ error: e.message }, 500);
    }
}