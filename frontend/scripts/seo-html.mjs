/**
 * The string work behind prerender-seo.mjs: putting one page's head and body
 * into the built index.html, and completing the sitemap. No I/O here, so it
 * can be tested without a build (src/__tests__/seo-html.test.ts).
 */

const DOMAIN = 'https://velxio.dev';

// nginx serves each prerendered route as `<route>/index.html` and
// 301-redirects the slash-less URL to add the trailing slash. Canonical +
// og:url must therefore use the slash form (== the served URL == the sitemap
// entry), or Google sees a canonical that points to a redirecting URL.
export const withSlash = (u) => (u.endsWith('/') ? u : `${u}/`);

/** Text for an HTML attribute or element: a title or a description can hold quotes, "<" or "&". */
export function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** replace() with the new text taken literally: in a plain string "$&" or "$1" would be read as a pattern. */
const put = (html, pattern, text) => html.replace(pattern, () => text);

const metaPattern = (attr, name) => new RegExp(`<meta ${attr}="${name}" content="[^"]*"`);

function setMeta(html, attr, name, value) {
  return put(html, metaPattern(attr, name), `<meta ${attr}="${name}" content="${escapeHtml(value)}"`);
}

/**
 * The page's own <head>: title, description, canonical, Open Graph and
 * Twitter tags, and the robots rule of a page that must stay out of the
 * index. Whatever is not given keeps the template's value. `image` is
 * { url, width, height, type }; only its url is required. `lang` and
 * `ogLocale` are for a page in another language.
 */
export function setPageHead(html, { title, description, url, image, noindex, lang, ogLocale }) {
  const canonical = withSlash(url);
  let out = put(html, /<title>[^<]*<\/title>/, `<title>${escapeHtml(title)}</title>`);
  out = setMeta(out, 'name', 'description', description);
  const canonicalTag = `<link rel="canonical" href="${escapeHtml(canonical)}" />`;
  out = out.includes('<link rel="canonical"')
    ? put(out, /<link rel="canonical"[^>]*\/>/, canonicalTag)
    : put(out, '</head>', `  ${canonicalTag}\n  </head>`);
  if (noindex) out = setMeta(out, 'name', 'robots', 'noindex, follow');
  if (lang) out = put(out, /<html lang="[^"]*"/, `<html lang="${escapeHtml(lang)}"`);
  if (ogLocale) out = setMeta(out, 'property', 'og:locale', ogLocale);
  for (const prefix of ['og', 'twitter']) {
    const attr = prefix === 'og' ? 'property' : 'name';
    out = setMeta(out, attr, `${prefix}:title`, title);
    out = setMeta(out, attr, `${prefix}:description`, description);
    if (image) {
      out = setMeta(out, attr, `${prefix}:image`, image.url.startsWith('/') ? `${DOMAIN}${image.url}` : image.url);
      out = setMeta(out, attr, `${prefix}:image:alt`, title);
    }
  }
  if (image) {
    // The template's size and type are its own picture's: the page's, or none.
    for (const key of ['type', 'width', 'height']) {
      out = image[key]
        ? setMeta(out, 'property', `og:image:${key}`, image[key])
        : put(out, new RegExp(`\\s*<meta property="og:image:${key}"[^>]*>`), '');
    }
  }
  return setMeta(out, 'property', 'og:url', canonical);
}

/** A block at the end of <head>. */
export function addToHead(html, block) {
  return put(html, '</head>', `  ${block}\n  </head>`);
}

/**
 * A page's structured data as a script tag; "<" escaped, so no text in it can
 * close the tag. The mark is useSEO's: the live page puts its own in its place.
 */
export function jsonLdTag(data) {
  return `<script type="application/ld+json" data-seo-page="1">${JSON.stringify(data).replace(/</g, '\\u003c')}</script>`;
}

/**
 * Swap the whole static #root-seo block (the template's fallback body) for
 * this page's rendered body. Located by string search, not by a regex
 * anchored on a following <script>: Vite hoists the module script into
 * <head>, so in the BUILT index.html the block is followed by </body>, and
 * the old regex never matched: every prerendered page shipped the homepage's
 * fallback body (same <h1>, same nav) under its own <head>.
 */
export function replaceRootSeo(html, seoBody) {
  const block = `<div id="root-seo" aria-hidden="true">${seoBody}</div>`;
  const start = html.indexOf('<div id="root-seo"');
  // No fallback block in this template: add ours before </body>.
  if (start === -1) return put(html, '</body>', `${block}\n  </body>`);
  const bodyEnd = html.indexOf('</body>', start);
  const end = html.lastIndexOf('</div>', bodyEnd === -1 ? html.length : bodyEnd);
  if (end === -1 || end < start) return html;
  return html.slice(0, start) + block + html.slice(end + '</div>'.length);
}

/**
 * The sitemap with an entry for every example page that was written.
 * generate-sitemap.mjs runs before the build and reads the ids it can find in
 * the text of a few data files; the examples of the other files, and the ones
 * an overlay registers from code, are only known here.
 */
export function addExamplesToSitemap(xml, ids) {
  const listed = new Set([...xml.matchAll(/<loc>https:\/\/velxio\.dev\/examples\/([^/<]+)\/<\/loc>/g)].map((m) => m[1]));
  const missing = ids.filter((id) => !listed.has(id));
  const entries = missing.map(
    (id) => `
  <url>
    <loc>${DOMAIN}/examples/${escapeHtml(id)}/</loc>
    <changefreq>monthly</changefreq>
    <priority>0.6</priority>
  </url>`,
  );
  return { xml: put(xml, /\s*<\/urlset>/, `${entries.join('')}\n\n</urlset>`), added: missing.length };
}
