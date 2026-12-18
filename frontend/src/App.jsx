import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import Hls from "hls.js";
import { fmt, resolveLanguage, translations } from "./i18n.js";
import { apiFetch, apiJson, apiNdjsonStream, getAccessToken, isOfflineError } from "./api.js";
import { isOnline, probeServer, subscribeReconnect } from "./pwa.js";
import { usePortalChrome, usePortalLanguage } from "./portal-chrome.js";
import { useCast } from "./cast.js";
import { CastButton, RemotePanel } from "./CastControls.jsx";
import VideoPlayer from "./VideoPlayer.jsx";
import { EpisodeRail, SeasonSelect, SourceSelect } from "./WatchPanels.jsx";
import { createAdFilterLoader } from "./adfilter.js";
import { subscribeRealtime } from "./realtime.js";
import { downloadIdentity, downloadStream, partialDownload, saveFinishedDownload } from "./download.js";
import ImeSafeInput from "./ImeSafeInput.jsx";
import { announceNow, consumePlayRequest, detachReceiver, useBrowserReceiver } from "./castReceiver.js";

/**
 * `exact` is the difference between "take me to this" and "take me to this
 * title". A row of history means the first — it is a bookmark of one viewing —
 * so its season and episode are honoured as given. Everywhere else they are
 * only a fallback for a title with no progress; see `getResumeSeason`.
 *
 * Duplicated in UserPortal.jsx with different parameter names and an identical
 * wire format. Change both.
 */
function encodeViewState({ provider, url, title, mediaType, posterUrl, seasonUrl, episode, exact }) {
  try {
    const obj = { p: provider, u: url, t: title, m: mediaType };
    if (posterUrl) obj.ps = posterUrl;
    if (seasonUrl) obj.s = seasonUrl;
    if (episode)   obj.ep = episode;
    if (exact)     obj.x = 1;
    // Unicode-safe: percent-encode → Latin1 bytes → base64
    const latin1 = encodeURIComponent(JSON.stringify(obj)).replace(/%([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
    return btoa(latin1).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  } catch {
    return "";
  }
}

function decodeViewState(encoded) {
  try {
    const padded = encoded + "===".slice((encoded.length + 3) % 4);
    const latin1 = atob(padded.replace(/-/g, "+").replace(/_/g, "/"));
    const json = decodeURIComponent(latin1.split("").map(c => "%" + c.charCodeAt(0).toString(16).padStart(2, "0")).join(""));
    const obj = JSON.parse(json);
    return { provider: obj.p, url: obj.u, title: obj.t, mediaType: obj.m, posterUrl: obj.ps || "", seasonUrl: obj.s || null, episode: obj.ep || null, exact: Boolean(obj.x) };
  } catch {
    return null;
  }
}

function toQuery(params) {
  const search = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== "") {
      search.set(key, value);
    }
  });
  return search.toString();
}

function normalizeMediaTypeLabel(mediaType, t) {
  return mediaType === "movie" ? t.typeMovie : t.typeTv;
}

/**
 * Providers sometimes list one stream under two labels, so a source is only
 * identified by label *and* URL together — comparing URLs alone highlighted
 * both rows as playing.
 */
function sourceKey(source) {
  return source ? `${source.sourceLabel}:${source.url}` : "";
}

function getSourcePlaybackMode(source, activeSource, playbackMode) {
  if (!source) return "";
  if (source.preferProxy) return "proxy";
  if (sourceKey(activeSource) === sourceKey(source)) return playbackMode || "direct";
  return "direct";
}

function formatSourceDuration(seconds, t) {
  const safe = Math.max(0, Math.floor(Number(seconds) || 0));
  if (!safe) return t.sourceDurationUnknown;
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, "0")}m ${String(secs).padStart(2, "0")}s`;
  return `${minutes}m ${String(secs).padStart(2, "0")}s`;
}

async function fetchPreferredSourceLabel(providerKey, mediaType, title) {
  if (!providerKey || !title) return "";
  try {
    const payload = await apiJson(
      `/api/me/source-preference?${toQuery({ providerKey, mediaType, title })}`,
    );
    return payload.preference?.sourceLabel || "";
  } catch {
    return "";
  }
}

function withCurrentOrigin(url) {
  if (!url) return url;
  try {
    return new URL(url, window.location.origin).toString();
  } catch {
    return url;
  }
}

/**
 * The roads this browser may take to a source's media. A `preferProxy` source
 * (VidSrc) hands over its CDN URL as `directUrl` for the clients that can send
 * the Referer that CDN demands — native players, a television being cast to —
 * but a browser cannot, so here it has exactly one road: the proxy. Returning
 * no direct road is what keeps every caller from trying it, falling back from
 * it, or scoring its host on the strength of a failure that was never the
 * host's.
 */
/** The HTTP status an hls.js error carries, or 0 when nothing answered. */
function hlsErrorStatus(data) {
  return Number(data?.response?.code ?? data?.networkDetails?.status) || 0;
}

function browserRoads(source) {
  if (!source) return { directUrl: null, proxyUrl: null, preferProxy: false };
  const directUrl = source.directUrl || source.url || null;
  const proxyUrl = source.proxyUrl || null;
  if (source.preferProxy) {
    return { directUrl: null, proxyUrl: proxyUrl || directUrl, preferProxy: true };
  }
  return { directUrl, proxyUrl, preferProxy: false };
}

function normalizeSourceList(sources) {
  // Anything on this origin's /api/ surface authenticates by query token, so
  // every road into the proxy carries one. A directUrl on another origin — a
  // CDN, including a VidSrc source's absolute CDN URL — is left exactly as the
  // server sent it: it is handed to televisions verbatim.
  const addToken = (absolute) => {
    if (!absolute) return absolute;
    try {
      const url = new URL(absolute, window.location.origin);
      if (url.origin !== window.location.origin || !url.pathname.startsWith("/api/")) return absolute;
      if (url.searchParams.has("accessToken")) return absolute;
      url.searchParams.set("accessToken", getAccessToken() || "");
      return url.toString();
    } catch {
      return absolute;
    }
  };
  return (sources || []).map((source) => ({
    ...source,
    directUrl: addToken(withCurrentOrigin(source.directUrl || source.url)),
    proxyUrl: addToken(withCurrentOrigin(source.proxyUrl || "")),
  }));
}

function normalizeSourceItem(source) {
  return normalizeSourceList([source])[0];
}

/**
 * Providers whose TV items arrive with a show-wide season list. The others
 * hand back a flat episode list for the URL they were given. Anything that
 * asks "is this a season-based show?" goes through this one test, so adding a
 * provider is one entry rather than a hunt for every special case.
 */
const SEASONED_PROVIDERS = new Set(["movieffm", "vidsrc"]);

function hasSeasonList(detail) {
  return detail?.mediaType === "tv"
    && SEASONED_PROVIDERS.has(detail?.provider)
    && Array.isArray(detail?.seasons)
    && detail.seasons.length > 0;
}

function progressKey(seasonUrl, episodeLabel) {
  return `${seasonUrl || ""}::${episodeLabel || ""}`;
}

function buildProgressMap(entries) {
  const map = {};
  for (const entry of entries) {
    map[progressKey(entry.seasonUrl, entry.episodeLabel)] = entry;
  }
  return map;
}

function getSeasonStatus(seasonUrl, progressMap) {
  const entries = Object.values(progressMap).filter(
    (e) => (e.seasonUrl || "") === (seasonUrl || ""),
  );
  if (!entries.length) return "";
  if (entries.every((e) => e.isCompleted)) return "pill-completed";
  if (entries.some((e) => !e.isCompleted && (e.progressPercent || 0) > 0)) return "pill-in-progress";
  return "";
}

/**
 * The season to open when a title is picked.
 *
 * A title is opened from several places — a search result, a favourite, a row
 * of history — and only some of them carry a position. None of that should
 * decide where a person lands: what they watched last should, and it should be
 * the same answer whichever door they came through. So the season holding the
 * most recent progress wins, and `fallbackSeasonUrl` is consulted only when
 * nothing has been watched.
 *
 * That fallback is what a favourite remembers: the season that was on screen
 * when the heart was tapped. It is a reasonable guess for a title never watched
 * and simply wrong for one that has been, which is why it loses to progress.
 *
 * Mirrors `ResumeRules.resumeSeason` in android/core and ios/StreamHub/Core.
 */
function getResumeSeason(seasons, progressMap, fallbackSeasonUrl) {
  if (!seasons.length) return null;
  const latest = Object.values(progressMap)
    .filter((entry) => entry.seasonUrl)
    .sort((a, b) => new Date(b.lastWatchedAt) - new Date(a.lastWatchedAt))[0];
  // A season can go missing between watching it and coming back: providers
  // renumber and re-list. Falling through beats landing on nothing.
  return seasons.find((s) => s.url === latest?.seasonUrl)
    || seasons.find((s) => s.url === fallbackSeasonUrl)
    || seasons[0];
}

// Returns the episode label to resume, or null if the season is fully done.
function getResumeEpisode(episodes, seasonUrl, progressMap) {
  if (!episodes.length) return null;
  const entries = episodes
    .map((ep) => progressMap[progressKey(seasonUrl, ep)])
    .filter(Boolean)
    .sort((a, b) => new Date(b.lastWatchedAt) - new Date(a.lastWatchedAt));
  if (!entries.length) return episodes[0];
  const last = entries[0];
  if (last.isCompleted) {
    const idx = episodes.indexOf(last.episodeLabel);
    return episodes[idx + 1] ?? null;
  }
  return last.episodeLabel;
}

// Most sources for an episode are the same encode, so the most common runtime
// is the true content length. Sources that run longer are carrying ads the
// playlist filter could not identify (they serve ad segments from the same
// directory as the feature), and shorter ones are truncated rips.
const MIN_MODAL_AGREEMENT = 2;
const SOURCE_PICK_GRACE_MS = 2500;
/**
 * How long a saved preference may hold the pick open.
 *
 * Sources are probed in parallel and streamed back as each finishes, so the
 * preferred one is not reliably among the first to arrive — and the metadata
 * cache made this worse rather than better: the episode on screen has its
 * probe cached and answers instantly, while the *next* episode starts cold and
 * arrives in whatever order the CDNs happen to answer. That is what made a
 * hand-picked source hold for the episode it was picked on and then change on
 * the one after.
 *
 * So the grace window no longer commits while the preferred source could still
 * be coming. It is a wait, not a guarantee: a source list that simply does not
 * carry that label must not hang the page, hence the ceiling.
 */
const PREFERENCE_WAIT_MS = 6000;
/**
 * Slack allowed before a preferred source is judged to be carrying ads the
 * filter could not see. Measured runtimes of the same episode differ by
 * seconds between encodes; an ad break is minutes.
 */
const PREFERENCE_DURATION_SLACK_SECONDS = 60;

function modalDuration(list) {
  const counts = new Map();
  for (const source of list) {
    const seconds = source.durationSeconds;
    if (Number.isFinite(seconds) && seconds > 0) counts.set(seconds, (counts.get(seconds) || 0) + 1);
  }
  let best = null;
  let bestCount = 0;
  for (const [seconds, count] of counts) {
    if (count > bestCount || (count === bestCount && best !== null && seconds < best)) {
      best = seconds;
      bestCount = count;
    }
  }
  return bestCount >= MIN_MODAL_AGREEMENT ? best : null;
}

function insertSourceSorted(prev, source) {
  const next = [...prev, source];
  const modal = modalDuration(next);
  return next.sort((a, b) => {
    if (modal) {
      const aOff = Math.abs((Number.isFinite(a.durationSeconds) ? a.durationSeconds : 0) - modal);
      const bOff = Math.abs((Number.isFinite(b.durationSeconds) ? b.durationSeconds : 0) - modal);
      if (aOff !== bOff) return aOff - bOff;
      // Same distance from the consensus: proven-clean ahead of presumed-clean.
      const aProven = (a.adSeconds || 0) > 0 ? 0 : 1;
      const bProven = (b.adSeconds || 0) > 0 ? 0 : 1;
      if (aProven !== bProven) return aProven - bProven;
    }
    const aDur = Number.isFinite(a.durationSeconds) ? a.durationSeconds : -1;
    const bDur = Number.isFinite(b.durationSeconds) ? b.durationSeconds : -1;
    return bDur - aDur;
  });
}

/**
 * `arrived` keeps stream order so ties resolve to whichever responded first.
 *
 * Matching the modal runtime is the primary gate: a source carrying ads the
 * filter cannot see runs longer than the consensus, and that holds even for
 * sources where *some* ads were detected — 5 of 18 sampled still sat 12-15s
 * above the modal after stripping, so `adSeconds > 0` alone is not a safe
 * signal. Within the modal group it does earn a tiebreak though: ads seen and
 * removed is proof of a clean result, where `adSeconds === 0` is only an
 * absence of evidence.
 */
/**
 * What this device has learnt about reaching each CDN host.
 *
 * Reachability is a property of the *viewer's* network, not of the source: a
 * mobile carrier that cannot resolve one CDN family fails it instantly and
 * forever, while the same host answers the server fine — which is why the
 * failure only ever surfaced on a phone, as a proxy fallback on every play.
 *
 * This is deliberately *not* a blacklist. Nothing is ever excluded, and no
 * host is ever written off: a host is only ever ordered later than its
 * rivals, so a source on a host that has failed a hundred times is still
 * played when it is the only source there is. A blacklist cannot express
 * that, and cannot recover either — the previous version wrote a host off for
 * a fixed week, which outlived the Wi-Fi that caused it and went on steering
 * around a host that had been fine for six days.
 *
 * Instead each host carries a score built from what actually happened:
 * failures push it down, a segment that really played pulls it back up, and
 * the whole record decays with age so evidence from a network you have since
 * left stops counting. A host recovers on its own, because every successful
 * play is recorded too.
 */
const HOST_STATS_KEY = "streamhub.hostStats";
const HOST_STATS_HALF_LIFE_MS = 36 * 60 * 60 * 1000;
const HOST_STATS_FORGET_MS = 30 * 24 * 60 * 60 * 1000;
const HOST_STATS_MAX = 60;

function readHostStats() {
  try {
    const stored = JSON.parse(localStorage.getItem(HOST_STATS_KEY) || "{}");
    if (!stored || typeof stored !== "object") return {};
    const now = Date.now();
    const kept = {};
    for (const [host, stat] of Object.entries(stored)) {
      if (!stat || typeof stat !== "object") continue;
      const at = Number(stat.at) || 0;
      if (now - at > HOST_STATS_FORGET_MS) continue;
      kept[host] = { ok: Number(stat.ok) || 0, bad: Number(stat.bad) || 0, at };
    }
    return kept;
  } catch {
    return {};
  }
}

function hostOf(url) {
  try {
    const parsed = new URL(url, window.location.href);
    // Our own origin is never scored: a failure there is the server being
    // down, and steering around ourselves would be a strange way to say so.
    if (parsed.origin === window.location.origin) return "";
    return parsed.host;
  } catch {
    return "";
  }
}

/**
 * Both counts decay by age before the new evidence lands, so a run of
 * failures on one network fades once that network is behind you rather than
 * standing until a fixed expiry. Capped so a host cannot accumulate a score
 * so large that later evidence could never move it.
 */
function recordHostResult(url, outcome) {
  const host = hostOf(url);
  if (!host) return;
  try {
    const stats = readHostStats();
    const now = Date.now();
    const previous = stats[host] || { ok: 0, bad: 0, at: now };
    const decay = 2 ** (-(now - previous.at) / HOST_STATS_HALF_LIFE_MS);
    const next = {
      ok: Math.min(HOST_STATS_MAX, previous.ok * decay + (outcome === "ok" ? 1 : 0)),
      bad: Math.min(HOST_STATS_MAX, previous.bad * decay + (outcome === "ok" ? 0 : 1)),
      at: now,
    };
    stats[host] = { ok: Number(next.ok.toFixed(3)), bad: Number(next.bad.toFixed(3)), at: now };
    localStorage.setItem(HOST_STATS_KEY, JSON.stringify(stats));
  } catch { /* storage refused — ordering just stays naive */ }
}

/**
 * How much this device distrusts a host, from 0 (no evidence, or proven good)
 * to 1 (nothing but recent failures). Used only to *order* candidates.
 */
function hostPenalty(url) {
  const host = hostOf(url);
  if (!host) return 0;
  const stat = readHostStats()[host];
  if (!stat) return 0;
  const decay = 2 ** (-(Date.now() - stat.at) / HOST_STATS_HALF_LIFE_MS);
  const bad = stat.bad * decay;
  const ok = stat.ok * decay;
  if (bad <= 0) return 0;
  return bad / (bad + ok + 1);
}

/**
 * A host with a bad record is ordered behind its rivals, never dropped. The
 * threshold is what "behind" means in a binary test: below it the evidence is
 * too thin to reorder anything.
 */
const HOST_DOUBT = 0.5;

function pickAutoSource(arrived, preferredLabel) {
  // Hosts this device has struggled with sort to the back — by score, so a
  // host that failed once yesterday loses to a clean one but still beats a
  // host that has failed every time. Stable, so arrival order breaks ties.
  // A preferProxy source never touches its CDN from here, so this device's
  // record of that host says nothing about it: scored by the road it takes.
  const doubt = (source) => {
    const roads = browserRoads(source);
    return hostPenalty(roads.directUrl || roads.proxyUrl);
  };
  const ranked = [...arrived].sort((a, b) => doubt(a) - doubt(b));
  const modal = modalDuration(ranked);
  // Only meaningful as a comparison: "worse than something else here". With a
  // single source, or when every host is equally doubted, nothing is skipped.
  const best = ranked.length ? doubt(ranked[0]) : 0;
  const suspect = (source) => doubt(source) >= HOST_DOUBT && doubt(source) > best;

  if (preferredLabel) {
    const preferred = ranked.find((source) => source.sourceLabel === preferredLabel);
    // Honour the saved choice unless it runs materially longer than the
    // consensus, which means it carries ads the filter cannot see. Picking it
    // once should not pin every later episode to an ad-laden source — nor to a
    // host that keeps failing here while a better one is on offer.
    //
    // The allowance matters: runtimes are measured per source, and two encodes
    // of the same episode routinely differ by a few seconds over different
    // recap and credit handling. Exact agreement threw the preference away over
    // a one-second difference and re-picked every episode. An ad break is
    // minutes, so a minute of slack separates the two cases comfortably.
    if (preferred
      && (!modal || (preferred.durationSeconds ?? 0) <= modal + PREFERENCE_DURATION_SLACK_SECONDS)
      && !suspect(preferred)) {
      return { source: preferred, fromPreference: true };
    }
  }

  if (modal) {
    const onModal = ranked.filter((source) => source.durationSeconds === modal);
    if (onModal.length) {
      // Ads seen and removed is proof of a clean result, but not worth
      // landing on a host that keeps failing when a peer of equal runtime
      // does not: onModal is already ordered by doubt, so [0] is the least
      // doubted of the group.
      const proven = onModal.find((source) => (source.adSeconds || 0) > 0);
      const choice = proven && !suspect(proven) ? proven : onModal[0];
      return { source: choice, fromPreference: false };
    }
  }
  return { source: ranked[0] || null, fromPreference: false };
}

function posterProxyUrl(url) {
  if (!url) return "";
  return withCurrentOrigin(`/api/poster?target=${encodeURIComponent(url)}&accessToken=${encodeURIComponent(getAccessToken())}`);
}

/**
 * A poster that has no image draws one: the title's own initial on a gradient
 * derived from the title, so every fallback tile is stable for its title and
 * different from its neighbours'. Printing "No Image" made the gap the most
 * prominent text on the card.
 */
/**
 * Whether this document has already mounted the watch page once. The first
 * mount of a page load is a restore — a reload, a reopened tab, a Home Screen
 * app coming back — and restores must never send playback anywhere. Every
 * later mount can only be reached by navigating inside the app, which is a
 * person clicking a title.
 */
let appNavigatedOnce = false;

function PosterPlaceholder({ alt, className }) {
  const text = String(alt || "").trim();
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
  const hue = hash % 360;
  return (
    <div
      className={`${className || ""} poster-placeholder`}
      aria-label={alt}
      style={{
        background: `linear-gradient(160deg, hsl(${hue} 42% 26%), hsl(${(hue + 45) % 360} 48% 13%))`,
      }}
    >
      <span>{text ? [...text][0].toUpperCase() : "▶"}</span>
    </div>
  );
}

function PosterImage({ src, alt, className, fallbackClassName }) {
  const [failedSrc, setFailedSrc] = useState(null);
  if (!src || failedSrc === src) {
    return <PosterPlaceholder alt={alt} className={fallbackClassName ?? className} />;
  }
  return (
    <img
      src={posterProxyUrl(src)}
      alt={alt}
      className={className}
      loading="lazy"
      onError={() => setFailedSrc(src)}
    />
  );
}

function BrowseHome({ continueItems, favoriteItems, t, onSelect }) {
  const featured = continueItems[0] || favoriteItems[0];
  const open = (entry) => onSelect({
    provider: entry.providerKey,
    url: entry.itemUrl,
    title: entry.title,
    mediaType: entry.mediaType,
    posterUrl: entry.posterUrl,
  }, entry.seasonUrl, entry.episodeLabel);

  function describe(entry) {
    const episode = entry.nextUp ? fmt(t.contUpNextAfter, { ep: entry.episodeLabel }) : entry.episodeLabel;
    return [entry.providerKey, normalizeMediaTypeLabel(entry.mediaType, t), episode].filter(Boolean).join(" · ");
  }

  return (
    <div className="browse-home">
      <section className="hero-section">
        {featured?.posterUrl && (
          <PosterImage src={featured.posterUrl} alt="" className="hero-art" fallbackClassName="sr-only" />
        )}
        <div className="hero-copy">
          <p className="hero-kicker">{continueItems.length ? t.navContinue : featured ? t.navFavorites : "StreamHub"}</p>
          <h1 className="hero-title">{featured?.title || t.searchPlaceholder}</h1>
          <p className="hero-sub">{featured ? describe(featured) : t.searchHint}</p>
          <button type="button" className="hero-action" onClick={() => {
            if (featured) open(featured);
            else document.querySelector('.usr-searchbox input[name="q"]')?.focus();
          }}>
            <svg viewBox="0 0 24 24" width="19" height="19" aria-hidden="true">
              {featured ? <path fill="currentColor" d="M5 4q0-3 3-1.5l13 8q2.5 1.5 0 3l-13 8Q5 23 5 20Z" />
                : <g fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/></g>}
            </svg>
            {continueItems.length ? t.resume : featured ? t.playNow : t.searchButton}
          </button>
        </div>
      </section>
      {[
        { title: t.navContinue, to: "/continue", entries: continueItems },
        { title: t.navFavorites, to: "/favorites", entries: favoriteItems },
      ].map(({ title, to, entries }) => entries.length > 0 && (
        <section className="browse-rail" key={to}>
          <h2><Link to={to}>{title} <span aria-hidden="true">›</span></Link></h2>
          <div className="browse-strip">
            {entries.slice(0, 12).map((entry) => (
              <button className="result-card" type="button" key={entry.id} onClick={() => open(entry)}>
                <span className="result-card-art">
                  <PosterImage src={entry.posterUrl} alt={entry.title} className="poster-img" fallbackClassName="poster-fallback" />
                  {!entry.nextUp && entry.progressPercent > 0 && (
                    <span className="browse-progress"><span style={{ width: `${entry.progressPercent}%` }} /></span>
                  )}
                </span>
                <span className="result-card-text">
                  <span className="result-card-title">{entry.title}</span>
                  <span className="result-card-meta">{describe(entry)}</span>
                </span>
              </button>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

function App({ continueItems = [], favoriteItems = [] }) {
  const location = useLocation();
  // The portal owns the language so the sidebar and the other pages follow the
  // switch rendered here; the local state is only the standalone fallback.
  const portalLanguage = usePortalLanguage();
  const [localLanguage, setLocalLanguage] = useState(resolveLanguage());
  const language = portalLanguage?.language ?? localLanguage;
  const setLanguage = portalLanguage?.setLanguage ?? setLocalLanguage;
  const t = translations[language];
  const [query, setQuery] = useState("");
  const [providerFilter, setProviderFilter] = useState("all");
  const [results, setResults] = useState([]);
  const [pendingSearchProviders, setPendingSearchProviders] = useState([]);
  const searching = pendingSearchProviders.length > 0;
  const [error, setError] = useState("");
  // A title the provider answered "nothing here" for. Held apart from `error`
  // because it is not a failure to retry but a dead end to leave: the banner it
  // drives carries the way out.
  const [goneItem, setGoneItem] = useState(null);
  const [selectedItem, setSelectedItem] = useState(null);
  const [itemDetail, setItemDetail] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [episodes, setEpisodes] = useState([]);
  const [selectedSeason, setSelectedSeason] = useState(null);
  const [selectedEpisode, setSelectedEpisode] = useState("");
  const [sources, setSources] = useState([]);
  const [sourcesLoading, setSourcesLoading] = useState(false);
  const [activeSource, setActiveSource] = useState(null);
  const cast = useCast();
  const castTargetId = cast.target?.sessionId || null;
  // Whether the player area is the remote panel rather than the video. The
  // <video> element is unmounted while it is, so anything holding on to the
  // element has to let go on the way in and pick the new one up on the way out.
  const remoteMode = Boolean(cast.target || cast.lostDevice);
  const castStateRef = useRef({});
  /**
   * Where the local video was when it was handed to a television through the
   * picker. The element is gone by the time the send happens — the remote
   * panel replaces it — so the position is taken while it still exists.
   */
  const handoffPositionRef = useRef(0);

  /**
   * Whether this page has been *asked* to play something on the television.
   *
   * "idle": connected at most as a remote — a restored page starts here, and
   * stays here however many sources auto-select. "armed": a gesture asked for
   * playback; the next committed source goes to the set. "sent": it went.
   * Being connected never implies armed — that conflation was the bug where
   * reopening the app hijacked whatever the television was playing.
   */
  const [castSendState, setCastSendState] = useState("idle");

  // The one place a play command leaves this page. Armed only by gestures —
  // tapping a source, an episode, a neighbour, a title, or the explicit
  // play-on-television button — and consumed by the send, so however many
  // times the page reloads or reattaches afterwards, the television is left
  // to what it was doing.
  useEffect(() => {
    if (!castTargetId || !activeSource || castSendState !== "armed") return;
    if (!sendToTelevision(activeSource)) return;
    setCastSendState("sent");

    // Handing the episode over stops this tab outright: hls.js is destroyed
    // rather than paused because a paused instance keeps filling its buffer,
    // and the element is emptied so nothing can resume it by accident.
    const video = videoRef.current;
    if (video) {
      video.onerror = null;
      video.pause();
      video.removeAttribute("src");
      video.load();
    }
    // Not inside the branch above: by now the remote panel has usually
    // replaced the element, and an instance left attached to the detached one
    // went on buffering the whole film while the television played it.
    hlsRef.current?.destroy();
    hlsRef.current = null;
    setHlsInstance(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [castTargetId, activeSource, castSendState]);

  // The same for any other way into the remote panel — a remembered
  // television coming back, a set picked without sending anything. The
  // element is unmounted either way; nothing should be loading into it.
  useEffect(() => {
    if (!remoteMode) return;
    hlsRef.current?.destroy();
    hlsRef.current = null;
    setHlsInstance(null);
  }, [remoteMode]);

  /**
   * Whether the receiver is showing the very episode this page has open.
   * Decides whether "play this there" is worth offering, and lets a sent
   * episode that later ends — stopped at the set, finished, replaced — offer
   * the button again instead of leaving the page stuck on "sent".
   */
  const receiverShowsThis = Boolean(cast.target?.state?.itemUrl)
    && cast.target.state.itemUrl === selectedItem?.url
    && (cast.target.state.episodeLabel || null) === (selectedEpisode || null);
  const sentSeenRef = useRef(false);
  useEffect(() => {
    if (castSendState !== "sent") {
      sentSeenRef.current = false;
      return;
    }
    if (receiverShowsThis) sentSeenRef.current = true;
    else if (sentSeenRef.current) setCastSendState("idle");
  }, [castSendState, receiverShowsThis]);

  // Losing or leaving the television clears the ask: whatever is chosen next
  // should be judged on its own gesture, not inherit an old one.
  useEffect(() => {
    if (!castTargetId) setCastSendState("idle");
  }, [castTargetId]);

  // Choosing where to play happens over the video, so the video waits for the
  // answer. Paused on the picker opening; resumed only when the picker closes
  // with nothing chosen — picking a television keeps it paused, because from
  // that moment the episode belongs to the television. Only a pause this
  // effect made is undone, so a picker opened over an already-paused video
  // does not start it by being dismissed.
  const pausedForPickerRef = useRef(false);
  useEffect(() => {
    // Read fresh on each branch, and not required on the way out: choosing a
    // television swaps the video for the remote panel *before* the picker
    // closes, so the element is already gone when the hand-off has to be
    // armed. Bailing out on a missing element is what made moving a playing
    // video to the television do nothing at all.
    const video = videoRef.current;
    if (cast.pickerOpen) {
      if (video && !video.paused) {
        pausedForPickerRef.current = true;
        handoffPositionRef.current = video.currentTime || 0;
        video.pause();
      }
    } else if (pausedForPickerRef.current) {
      pausedForPickerRef.current = false;
      if (cast.target) {
        // The picker opened over a *playing* video and closed on a chosen
        // television: that is a hand-off, asked for as plainly as tapping a
        // source. A restored page never gets here — its video was already
        // paused when the picker opened, so nothing was interrupted and
        // nothing is sent.
        setCastSendState("armed");
      } else {
        handoffPositionRef.current = 0;
        if (video) void video.play().catch(() => {});
      }
    }
  }, [cast.pickerOpen, cast.target]);

  // Stop means stop. Both Stop and "Play here" leave this tab with no
  // television, and the player effect starts playing the moment there is none —
  // which is right for "Play here" and precisely wrong for Stop. Forgetting the
  // source is what tells the two apart.
  //
  // Adjusted during render rather than in an effect on purpose: an effect would
  // run in the same commit as the player's, which would already have started
  // loading a video that the next commit then tore down — audible as a stab of
  // sound from the laptop on the way to silence.
  const [lastCastStop, setLastCastStop] = useState(cast.stopped);
  if (cast.stopped !== lastCastStop) {
    setLastCastStop(cast.stopped);
    setActiveSource(null);
  }

  /**
   * Hand the source that just became active to the connected television.
   *
   * Everything it sends comes out of a ref, because its caller is the player
   * effect and that effect must run on the source changing and on nothing else.
   * Returns whether the command actually went out, so a closed socket can fall
   * back to playing here.
   */
  function sendToTelevision(source) {
    const { play, payload, resume, nextEpisodeLabel, prevEpisodeLabel, targetState } = castStateRef.current;
    if (!play || !payload || !source) return false;
    // A video that was playing here when the set was chosen carries on from
    // where it was, not from the progress record, which lags it.
    const handoffAt = handoffPositionRef.current;
    handoffPositionRef.current = 0;

    // Switching the source of the episode the television is already showing
    // continues from where the television *is*, not from the account's saved
    // progress — progress pings lag the picture by several seconds, and a
    // thirty-second courtesy rewind on top made every source switch feel
    // like a seek backwards. A different episode still resumes the saved way.
    const liveHandover = targetState?.itemUrl
      && targetState.itemUrl === payload.itemUrl
      && (targetState.episodeLabel || null) === (payload.episodeLabel || null)
      && targetState.positionMs > 0;

    return play({
      ...payload,
      sourceLabel: source.sourceLabel,
      // The absolute CDN URL even for a preferProxy source: the television
      // fetches it itself, and the server resolves the Referer its CDN wants
      // for native clients. browserRoads is for this browser's own fetches.
      directUrl: source.directUrl || source.url,
      // The same thirty-second rewind the local player applies, so handing a
      // title to a television lands where it would have landed here.
      resumeAtSeconds: liveHandover
        ? Math.max(0, targetState.positionMs / 1000 - 2)
        : handoffAt > 0
          ? handoffAt
          : resume?.isCompleted
            ? 0
            : Math.max(0, (resume?.positionSeconds || 0) - 30),
      nextEpisodeLabel,
      prevEpisodeLabel,
    });
  }

  const [playbackMode, setPlaybackMode] = useState("");
  // Which machinery is actually playing: hls.js over ManagedMediaSource
  // (iOS 17.1+), hls.js over MediaSource, or the native HLS stack. Shown
  // beside the mode chip so a report from a phone names its path.
  const [playbackEngine, setPlaybackEngine] = useState("");
  const [autoSelectedFromPreference, setAutoSelectedFromPreference] = useState(false);
  const [itemProgressMap, setItemProgressMap] = useState({});
  const [playerError, setPlayerError] = useState("");
  // Information about playback that is still going — a quality step-down.
  // Kept apart from playerError on purpose: that one renders as an error and
  // is what the reconnect handler reads as "playback died, restart it".
  const [playerNotice, setPlayerNotice] = useState("");
  const playerNoticeTimerRef = useRef(null);
  // Re-obtains the sources of whatever is on screen with fresh tokens: set by
  // the loader that produced them. Used when a road answers 401/403, which
  // means a token baked into the URLs expired, not that the source is dead.
  const renewSourcesRef = useRef(null);
  const lastRenewAtRef = useRef(0);
  const showPlayerNotice = useCallback((text) => {
    clearTimeout(playerNoticeTimerRef.current);
    setPlayerNotice(text);
    if (text) playerNoticeTimerRef.current = setTimeout(() => setPlayerNotice(""), 8000);
  }, []);
  useEffect(() => () => clearTimeout(playerNoticeTimerRef.current), []);
  const [availableProviders, setAvailableProviders] = useState([]);
  const [favoriteEntries, setFavoriteEntries] = useState([]);
  const [resumeProgress, setResumeProgress] = useState(null);
  const [markBulkDialog, setMarkBulkDialog] = useState(null);
  const [nextEpPrompt, setNextEpPrompt] = useState(null);
  const promptDismissedRef = useRef(false);
  const [hlsInstance, setHlsInstance] = useState(null);
  const hlsRef = useRef(null);
  // Read by the fatal-error handler, which outlives the render that made it:
  // a reused instance keeps its first handler, and without this it would fall
  // back to the previous episode's proxy.
  const sourceUrlsRef = useRef({ directUrl: null, proxyUrl: null, preferProxy: false });
  // How many rungs a max-quality source has already been stepped down. Reset
  // with the source, so the next episode (or an explicit re-pick) starts at
  // the top of its own ladder again.
  const qualityDowngradesRef = useRef(0);
  /**
   * Sources already tried and exhausted for the episode on screen, by
   * `sourceKey`. A source is only added once *both* its roads have died, so
   * the automatic walk down the list never revisits one, and never gives up
   * while an untried source remains. Cleared whenever a new set of sources
   * arrives, and whenever somebody picks one by hand — an explicit choice
   * means the list is theirs again.
   */
  const exhaustedSourcesRef = useRef(new Set());
  // The live source list, read by the failover: it runs from inside the player
  // effect's error handler, which outlives the render that created it.
  const sourcesRef = useRef([]);
  // A message that must outlive the reload it triggers — the player effect
  // clears playerError as it starts, so a failover leaves its notice here.
  const pendingNoticeRef = useRef("");
  const [adCuts, setAdCuts] = useState([]);
  const [download, setDownload] = useState(null);
  const downloadAbortRef = useRef(null);
  const videoRef = useRef(null);
  const tRef = useRef(t);
  const restoredFromUrlRef = useRef(false);
  const searchRequestIdRef = useRef(0);
  // What question the cached result groups answer, and what is fetched or in
  // flight — read by the provider filter, which tops results up rather than
  // re-asking for what is already on screen.
  const lastSearchQueryRef = useRef("");
  const resultsRef = useRef([]);
  const pendingSearchRef = useRef([]);
  const lastProgressSentRef = useRef(0);
  const sourcesAbortRef = useRef(null);
  const navigationRef = useRef(0);
  const manualSourceRef = useRef(false);
  useEffect(() => { tRef.current = t; }, [t]);

  /**
   * What to do again once the server is back.
   *
   * A title opened, a season picked, an episode's sources asked for, a search
   * run — each of these, when it dies for want of a network, leaves here the
   * call that would redo it. Only one is ever pending: whichever step failed
   * last is the one the person is looking at, and every step clears the slot
   * on its way in. An answer the server actually gave (a 404, a provider
   * error) is not kept: retrying it would get the same answer.
   */
  const retryRef = useRef(null);
  // Where the playhead was when playback died, so a restart after the outage
  // picks up there rather than from the top. Consumed by the restart alone —
  // a source picked by hand keeps its usual resume-from-progress behaviour.
  const errorPositionRef = useRef(0);
  const seekAfterLoadRef = useRef(0);
  // Set by the player effect when this load starts somewhere specific (an
  // outage restart, a failover, "Play here"), so the saved-progress seek that
  // follows does not drag it back to the resume point.
  const positionClaimedRef = useRef(false);
  // Bumped to run the player effect again on the same source.
  const [playbackAttempt, setPlaybackAttempt] = useState(0);
  // Bumped to run the one-shot loaders (providers) again after an outage.
  const [reconnectTick, setReconnectTick] = useState(0);
  const latestRef = useRef({});

  resultsRef.current = results;
  pendingSearchRef.current = pendingSearchProviders;
  sourcesRef.current = sources;
  latestRef.current = { playerError, activeSource, castTargetId, castLost: cast.lost };

  // "Play here" carries on from where the receiver *is*. The player effect
  // starts the moment the television is let go, and on its own it started
  // the episode from its saved progress — minutes behind a set that had been
  // playing it, since this page's resume point is whatever it was when the
  // episode was opened. Taken during render, before that effect runs; held
  // through a blip of the receiver's socket, dropped by Stop, and only used
  // when the receiver was showing the episode this page has open.
  const castHandBackRef = useRef({ id: null, state: null, stopped: 0 });
  if (castTargetId) {
    castHandBackRef.current = { id: castTargetId, state: cast.target?.state ?? null, stopped: cast.stopped };
  } else if (castHandBackRef.current.id && !cast.lost) {
    const { state, stopped } = castHandBackRef.current;
    castHandBackRef.current = { id: null, state: null, stopped: 0 };
    if (
      stopped === cast.stopped
      && state?.itemUrl
      && state.itemUrl === selectedItem?.url
      && (state.episodeLabel || null) === (selectedEpisode || null)
      && state.positionMs > 0
      && activeSource
    ) {
      seekAfterLoadRef.current = state.positionMs / 1000;
    }
  }

  const providerFilterOptions = useMemo(
    () => ["all", ...availableProviders.map((provider) => provider.key)],
    [availableProviders],
  );
  const visibleSearchGroups = useMemo(
    () => results.filter((group) =>
      (providerFilter === "all" || group.provider === providerFilter)
      && (group.items.length > 0 || pendingSearchProviders.includes(group.provider))),
    [results, pendingSearchProviders, providerFilter],
  );
  const currentPlaybackPayload = useMemo(() => {
    if (!selectedItem) return null;
    return {
      providerKey: selectedItem.provider,
      mediaType: itemDetail?.mediaType || selectedItem.mediaType || "unknown",
      title: selectedItem.title,
      posterUrl: selectedItem.posterUrl || "",
      itemUrl: selectedItem.url,
      detailUrl: itemDetail?.detailUrl || itemDetail?.seasonUrl || selectedItem.url,
      seasonUrl: selectedSeason?.url || itemDetail?.seasonUrl || null,
      seasonLabel: selectedSeason?.label || null,
      episodeLabel: selectedEpisode || null,
      sourceLabel: activeSource?.sourceLabel || null,
    };
  }, [selectedItem, itemDetail, selectedSeason, selectedEpisode, activeSource]);
  const currentEpIsCompleted = !!resumeProgress?.isCompleted;

  const isCurrentFavorite = useMemo(() => {
    if (!selectedItem) return false;
    return favoriteEntries.some((entry) => (
      entry.providerKey === selectedItem.provider
      && entry.itemUrl === selectedItem.url
      && (entry.seasonUrl || null) === (selectedSeason?.url || itemDetail?.seasonUrl || null)
      && (entry.episodeLabel || null) === (selectedEpisode || null)
    ));
  }, [favoriteEntries, selectedItem, selectedSeason, itemDetail, selectedEpisode]);

  // Destroying hls.js is what ends a Picture-in-Picture session: destroy()
  // detaches the media element, an emptied element closes the PiP window, and
  // the browser does not always say so. Doing it on every source change meant
  // continuing to the next episode killed the window while the control stayed
  // lit over nothing. It is torn down here instead — once, when the page goes.
  useEffect(() => () => {
    hlsRef.current?.destroy();
    hlsRef.current = null;
  }, []);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || (!activeSource?.directUrl && !activeSource?.proxyUrl)) {
      // During an episode change the element stays mounted for PiP. Silence
      // the previous episode even when the new one has no playable mirrors.
      video?.pause();
      hlsRef.current?.stopLoad();
      return undefined;
    }

    // Connected to a television, nothing loads here — playback either went to
    // the set (the effect below) or nobody asked for any, and both cases mean
    // this element stays dark. The sending itself lives in its own effect,
    // keyed on whether a gesture armed it: a restored page auto-selecting a
    // source is not a request to play anything anywhere.
    //
    // A *lost* television holds the same silence. The target is derived from
    // the live receiver list, so a blip of this tab's own socket — not the
    // television's — used to null it for a moment, and this effect answered
    // by blasting the episode out of the local speakers. Only the person
    // choosing to play here (which forgets the device) moves playback back.
    if (castTargetId || cast.lost) {
      return undefined;
    }

    // A failover's explanation survives the reload it causes; anything else
    // starts clean.
    setPlayerError(pendingNoticeRef.current);
    pendingNoticeRef.current = "";
    setPlayerNotice("");
    setPlaybackMode("");
    setAdCuts([]);
    // Set only by the restart after an outage. Taken here so a later load of
    // this same source — a manual pick, another retry — starts clean.
    const seekTo = seekAfterLoadRef.current;
    seekAfterLoadRef.current = 0;
    positionClaimedRef.current = seekTo > 0;
    if (seekTo > 0) {
      video.addEventListener("loadedmetadata", () => {
        if (Math.abs(video.currentTime - seekTo) > 1) video.currentTime = seekTo;
      }, { once: true });
    }
    setPlaybackEngine(
      Hls.isSupported()
        ? (typeof ManagedMediaSource !== "undefined" && typeof MediaSource === "undefined" ? "MMS" : "MSE")
        : "native",
    );

    // For a preferProxy source directUrl comes back null: the proxy is its
    // only road from a browser, so nothing below tries the CDN, falls back
    // from it, or blames its host.
    const { directUrl, proxyUrl, preferProxy } = browserRoads(activeSource);
    sourceUrlsRef.current = { directUrl, proxyUrl, preferProxy };
    // A new source starts its quality ladder from the top, whatever the
    // previous one had to fall back to.
    qualityDowngradesRef.current = 0;

    // Pin a max-quality source to its best rung as soon as the ladder is
    // known. Used by both hls paths — a fresh instance and the reused one.
    const pinMaxQuality = (instance) => {
      if (!latestRef.current.activeSource?.maxQuality || !instance.levels?.length) return;
      // hls.js sorts the ladder ascending by bitrate, so the last rung is
      // normally the best; ranking by height and then bitrate (never one
      // against the other) still finds it when a manifest leaves RESOLUTION
      // off some rungs. Ties go to the later, higher-bitrate rung.
      const rank = (level) => [level?.height || 0, level?.bitrate || 0];
      const best = instance.levels.reduce((bestIndex, level, index) => {
        const [height, bitrate] = rank(level);
        const [bestHeight, bestBitrate] = rank(instance.levels[bestIndex]);
        return height > bestHeight || (height === bestHeight && bitrate >= bestBitrate)
          ? index : bestIndex;
      }, 0);
      instance.currentLevel = best;
      instance.loadLevel = best;
      instance.autoLevelCapping = best;
    };

    function setMode(mode) { setPlaybackMode(mode); }

    // The playhead at the moment playback died. The proxy fallback starts
    // over from zero, so a zero here never overwrites a real position.
    function rememberErrorPosition() {
      if (video.currentTime > 0) errorPositionRef.current = video.currentTime;
    }

    // A CDN that died while the whole network was down is not a bad CDN, so
    // the failure is only recorded once the health probe proves the server
    // itself answers — which also starts the offline handling if it does not.
    //
    // A preferProxy source still probes — that is what notices the server
    // has gone and arms the reconnect retry — but records nothing: every
    // fetch went to our own proxy, so a failure is never the CDN host failing
    // this network. Read from the ref because a reused instance keeps the
    // first source's handlers.
    function markHostIfServerAnswers(url) {
      if (isOnline()) {
        probeServer().then((reachable) => {
          if (reachable && !sourceUrlsRef.current.preferProxy) recordHostResult(url, "bad");
        });
      }
    }

    /**
     * Give up on this source and try the next one that has not been tried.
     *
     * This is what makes a bad host survivable without excluding anything:
     * rather than refuse to play a host, the player plays it, and when both
     * its roads are dead it walks on. Ordered the same way the auto-pick
     * orders — closest to the consensus runtime first, least-doubted host
     * breaking ties — so the walk goes to the next *best* source, not merely
     * the next one in the list.
     *
     * Returns false when there is nothing left, which is when the error the
     * caller was about to show is the right thing to show.
     */
    function failOverToNextSource() {
      // The source as of now, not as of the render that built this handler: a
      // reused hls instance keeps its first error handler, so the closure's
      // activeSource can be a previous episode's. Writing that off would
      // burn the wrong entry and skip a source that never failed.
      const dead = latestRef.current.activeSource || activeSource;
      exhaustedSourcesRef.current.add(sourceKey(dead));
      const untried = sourcesRef.current.filter(
        (source) => !exhaustedSourcesRef.current.has(sourceKey(source)),
      );
      if (!untried.length) return false;
      const { source: next } = pickAutoSource(untried, "");
      if (!next) return false;
      // Resume where it died: this is the same film from another host, not a
      // restart. The player effect consumes both of these on the next load —
      // the notice through the ref, because the effect clears playerError on
      // its way in and would otherwise wipe the explanation.
      seekAfterLoadRef.current = errorPositionRef.current;
      errorPositionRef.current = 0;
      pendingNoticeRef.current = `${tRef.current.playbackSourceFailover} — ${next.sourceLabel || ""}`.trim();
      setActiveSource(next);
      return true;
    }

    function loadNative(url, mode) {
      setMode(mode);
      setHlsInstance(null);
      video.src = url;
      // The native path has no fragment events; enough data to play is the
      // same proof, and the counterpart to the failure recorded on error.
      video.addEventListener(
        "loadeddata",
        () => { if (!preferProxy) recordHostResult(mode === "proxy" ? url : directUrl, "ok"); },
        { once: true },
      );
      void video.play().catch(() => {});
    }

    function loadWithHls(url, mode, onFatalError) {
      // Buffer the whole film, not the next thirty seconds. These sources
      // come off scraped CDNs that stall and vanish mid-episode, and every
      // buffered minute is a minute those failures cannot touch — so the
      // target is the full runtime and the real limit is memory. The byte
      // cap scales with what the device reports (Chrome caps the report at
      // 8 GB); past it, hls.js's own quota handling pauses filling until
      // the playhead frees room, so an over-ask degrades into exactly the
      // old behaviour rather than an error.
      const memoryGb = navigator.deviceMemory || 4;
      const hls = new Hls({
        // Strips spliced ad segments out of each media playlist before
        // hls.js parses it, so they are never fetched and never reach the
        // timeline.
        pLoader: createAdFilterLoader(Hls, (result) => setAdCuts(result.cuts)),
        maxBufferLength: 4 * 3600,
        maxMaxBufferLength: 4 * 3600,
        maxBufferSize: Math.min(memoryGb * 150, 1500) * 1_000_000,
        // What has played stays buffered: rewinding inside a film should
        // never refetch, and the quota handler above reclaims it first when
        // memory actually runs short.
        backBufferLength: Infinity,
        // VidSrc sources carry maxQuality: the ladder is pinned to its top
        // rung below, and ABR must not quietly step around that pin.
        capLevelToPlayerSize: false,
      });
      setMode(mode);
      setHlsInstance(hls);
      hlsRef.current = hls;
      hls.loadSource(url);
      hls.attachMedia(video);
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        // Max-quality sources start at the top rung and stay there. Only the
        // fatal handler below steps down, and only when that rung will not
        // actually play — ABR never gets a say.
        pinMaxQuality(hls);
        void video.play().catch(() => {});
      });
      // A segment that actually arrived is the only proof a host is reachable
      // from here, and it is what lets a host climb back out: without
      // recording success, one bad evening would order a host last until the
      // record aged out. Only the first is recorded — a film is thousands of
      // segments, and a host does not become a thousand times more trusted
      // for playing one.
      hls.once(Hls.Events.FRAG_BUFFERED, (_event, data) => {
        if (!preferProxy) recordHostResult(data?.frag?.url || url, "ok");
      });
      // Where a break was is known twice over: as a sum of #EXTINF values, and
      // as the index of the segment that follows it. Once hls.js has the level
      // it can be asked where that segment actually starts, and its answer is
      // the timeline the seek bar is drawn against — the sum is not, from the
      // first discontinuity onwards, because after one of those the player
      // times the rest from the media's own timestamps. Re-anchoring here is
      // what stops a mark sitting a little further off the longer an episode
      // runs.
      hls.on(Hls.Events.LEVEL_LOADED, (_event, data) => {
        const fragments = data?.details?.fragments;
        if (!fragments?.length) return;
        setAdCuts((cuts) => cuts.map((cut) => {
          const fragment = fragments[cut.segment];
          return fragment && Number.isFinite(fragment.start)
            ? { ...cut, at: fragment.start }
            : cut;
        }));
      });
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (!data.fatal) return;
        // A max-quality source degrades one rung per fatal error before the
        // normal failover takes over — but only for an error that proves the
        // rung itself cannot play, never because bandwidth dipped and never
        // because the network went away. A death with no answer has to reach
        // onFatalError, which probes the server and arms the reconnect retry;
        // stepping down on it just burned the ladder while offline.
        const maxSource = latestRef.current.activeSource?.maxQuality;
        const failedLevel = Number.isInteger(data.frag?.level) ? data.frag.level
          : Number.isInteger(data.level) ? data.level
            : (hls.loadLevel >= 0 ? hls.loadLevel : hls.currentLevel);
        const recovery = maxSource ? rungFailure(data) : null;
        if (recovery && hls.levels?.length > 1 && failedLevel > 0
            && (qualityDowngradesRef.current < hls.levels.length - 1)) {
          qualityDowngradesRef.current += 1;
          const next = failedLevel - 1;
          // Shown now, and as a notice: playback carries on, so this must
          // not land in playerError (an error box, and the reconnect
          // handler's "restart the player" signal). It fades on its own.
          showPlayerNotice(tRef.current?.playbackQualityFallback || "");
          hls.currentLevel = next;
          hls.loadLevel = next;
          hls.autoLevelCapping = next;
          if (recovery === "media") {
            // A fatal media error tore down the buffer; startLoad() alone
            // never rebuilds it. recoverMediaError re-attaches the element
            // and resumes loading from the playhead, on the new rung.
            hls.recoverMediaError();
          } else {
            // A fatal network error stopped loading; resume it from here.
            hls.startLoad(video.currentTime > 0 ? video.currentTime : -1);
          }
          return;
        }
        onFatalError?.(hls, data);
      });
      return hls;
    }

    /**
     * Whether a fatal error indicts the rung that was loading, and if so how
     * to recover: "media" (it would not decode or append), "network" (the
     * server answered, and the answer was no), or null for anything that
     * might be the network itself — a timeout, a refused connection, a
     * response with no status. Manifest errors are not a rung's fault either:
     * without a master there is no ladder to step down.
     */
    function rungFailure(data) {
      if (data?.type === Hls.ErrorTypes.MEDIA_ERROR) return "media";
      if (data?.type !== Hls.ErrorTypes.NETWORK_ERROR) return null;
      const { details } = data;
      // A playlist arrived and was unusable: an answer, not an outage.
      if (details === Hls.ErrorDetails.LEVEL_PARSING_ERROR
          || details === Hls.ErrorDetails.LEVEL_EMPTY_ERROR) return "network";
      if (details !== Hls.ErrorDetails.LEVEL_LOAD_ERROR
          && details !== Hls.ErrorDetails.FRAG_LOAD_ERROR) return null;
      // xhr and fetch loaders both report status 0 when nothing answered.
      // Only a 4xx is the rung refusing; a 5xx is as likely the proxy or its
      // upstream being down, which is the failover's business. 401 and 403
      // are neither: a token baked into the URLs expired (our accessToken,
      // or VidSrc's playback JWT), and every rung — and every mirror, which
      // carries the same token — would refuse alike. The fatal handler
      // renews the sources instead.
      const status = hlsErrorStatus(data);
      if (status === 401 || status === 403) return null;
      return status >= 400 && status < 500 ? "network" : null;
    }

    // What actually broke, spelled out beside the fallback notice. An iPhone
    // has no console: this line on the screen is the only way a failure in
    // the field can name itself.
    function describeHlsError(data) {
      const url = data?.frag?.url || data?.context?.url || "";
      let host = "";
      try { host = url ? new URL(url).host : ""; } catch { /* not a URL */ }
      return [
        [data?.type, data?.details].filter(Boolean).join("/"),
        data?.response?.code ? `HTTP ${data.response.code}` : "",
        host,
      ].filter(Boolean).join(" · ");
    }

    // hls.js first: Chrome/Edge on macOS answer "maybe" to canPlayType for
    // HLS but cannot actually demux it, so trusting the native check strands
    // playback on DEMUXER_ERROR_COULD_NOT_PARSE. Native is the fallback for
    // engines without MSE (notably iOS Safari), which really do play HLS.
    if (Hls.isSupported()) {
      const existing = hlsRef.current;

      // Still attached to this element: point it at the new stream rather than
      // replacing it. loadSource keeps the media attached, so anything holding
      // on to the element — a Picture-in-Picture window above all — survives
      // the change of episode.
      if (existing && existing.media === video) {
        setMode(directUrl ? "direct" : "proxy");
        existing.loadSource(directUrl || proxyUrl);
        // The reused instance also owes the max-quality pin — it fires once
        // for the incoming manifest, the same as a fresh load would.
        existing.once(Hls.Events.MANIFEST_PARSED, () => pinMaxQuality(existing));
        // The instance is reused, so the success listener from its first load
        // is spent. Without this, every episode after the first would record
        // failures and never successes.
        existing.once(Hls.Events.FRAG_BUFFERED, (_event, data) => {
          if (!preferProxy) recordHostResult(data?.frag?.url || directUrl || proxyUrl, "ok");
        });
        void video.play().catch(() => {});
        return undefined;
      }

      // Attached to an element that has since gone — leaving the watch page
      // and coming back to another title. Nothing is holding it now.
      if (existing) {
        existing.destroy();
        hlsRef.current = null;
      }

      loadWithHls(directUrl || proxyUrl, directUrl ? "direct" : "proxy", (instance, data) => {
        const urls = sourceUrlsRef.current;
        rememberErrorPosition();
        instance.destroy();
        hlsRef.current = null;
        // An expired token, not a dead source: /api/stream's baked
        // accessToken (401), or a preferProxy source's playback JWT (403,
        // shared by every mirror of it). Fetch the sources again — they come
        // back with fresh tokens — and carry on where it died. At most once
        // every ten minutes, so a source that really answers 403 still
        // reaches the normal failover on its next death.
        const status = hlsErrorStatus(data);
        const expired = status === 401 || (status === 403 && urls.preferProxy);
        if (expired && renewSourcesRef.current && Date.now() - lastRenewAtRef.current > 10 * 60_000) {
          lastRenewAtRef.current = Date.now();
          // Consumed by the next load that has a source; the loader clears
          // activeSource first, and that pass of the effect returns before
          // reading it.
          seekAfterLoadRef.current = errorPositionRef.current;
          errorPositionRef.current = 0;
          Promise.resolve(renewSourcesRef.current()).catch((renewError) => {
            setPlayerError(renewError?.message || tRef.current.statusError);
          });
          return;
        }
        const detail = describeHlsError(data);
        // A connection-level death against the CDN — no HTTP status, nothing
        // answered — is this network telling us it cannot reach that host.
        // Remembered, so the auto-pick stops walking into it.
        if (data?.type === "networkError") {
          markHostIfServerAnswers(data?.frag?.url || data?.context?.url || urls.directUrl);
        }
        if (urls.proxyUrl && urls.directUrl && urls.directUrl !== urls.proxyUrl) {
          setPlayerError(detail ? `${tRef.current.playbackFallback} — ${detail}` : tRef.current.playbackFallback);
          loadWithHls(urls.proxyUrl, "proxy", (proxyInstance, proxyData) => {
            const proxyDetail = describeHlsError(proxyData);
            rememberErrorPosition();
            proxyInstance.destroy();
            hlsRef.current = null;
            // Both roads to this source are dead. The proxy fetches from the
            // server, so this is the source itself being gone rather than
            // this network's view of it — another source is the only thing
            // left to try, and failing to try it is how a dead CDN used to
            // end the evening.
            if (failOverToNextSource()) return;
            setPlayerError(proxyDetail ? `${tRef.current.statusError} — ${proxyDetail}` : tRef.current.statusError);
          });
        } else if (!failOverToNextSource()) {
          setPlayerError(detail ? `${tRef.current.statusError} — ${detail}` : tRef.current.statusError);
        }
      });
      return undefined;
    }

    if (video.canPlayType("application/vnd.apple.mpegurl") && preferProxy && proxyUrl) {
      // A preferProxy source's CDN needs a Referer only the server can send,
      // so the proxy is the one road and is already playable as-is — there is
      // nothing to fall back to, and wrapping it in /api/manifest would just
      // proxy the proxy.
      loadNative(proxyUrl, "proxy");
      video.onerror = () => {
        const err = video.error;
        const detail = err ? `MediaError ${err.code}${err.message ? ` ${err.message}` : ""}` : "";
        rememberErrorPosition();
        // Probes (and so notices an outage) but never scores a host.
        if (err?.code === 2) markHostIfServerAnswers(proxyUrl);
        if (!failOverToNextSource()) {
          setPlayerError(detail ? `${tRef.current.statusError} — ${detail}` : tRef.current.statusError);
        }
      };
      return () => { video.onerror = null; };
    }

    if (video.canPlayType("application/vnd.apple.mpegurl") && directUrl) {
      // The one path with no hls.js and therefore no ad filter. Fed the raw
      // playlist, an iPhone was the only client that actually played the
      // spliced ad runs — and their segments live on hosts a phone's network
      // often cannot reach, so direct playback died mid-ad while the proxy,
      // whose fetches leave from the server, sailed. The cleaned manifest
      // removes those runs server-side; the segment URLs stay the CDN's own,
      // so the server serves a playlist, not the film.
      const cleaned = withCurrentOrigin(
        `/api/manifest?target=${encodeURIComponent(directUrl)}&accessToken=${encodeURIComponent(getAccessToken())}`,
      );
      loadNative(cleaned, "direct");
      video.onerror = () => {
        const err = video.error;
        const detail = err ? `MediaError ${err.code}${err.message ? ` ${err.message}` : ""}` : "";
        rememberErrorPosition();
        // MEDIA_ERR_NETWORK on the native path: the manifest came from us,
        // so what died was a segment fetch against the CDN itself.
        if (err?.code === 2) markHostIfServerAnswers(directUrl);
        if (proxyUrl && video.src !== proxyUrl) {
          setPlayerError(detail ? `${tRef.current.playbackFallback} — ${detail}` : tRef.current.playbackFallback);
          loadNative(proxyUrl, "proxy");
        } else if (!failOverToNextSource()) {
          setPlayerError(detail ? `${tRef.current.statusError} — ${detail}` : tRef.current.statusError);
        }
      };
      return () => { video.onerror = null; };
    }

    setPlayerError(t.statusError);
    return undefined;
    // The session id, not the device object: that object is rebuilt from the
    // receiver list every time the server republishes it, and an effect that
    // now sends a play command must not re-fire on a list that has not changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSource, castTargetId, cast.lost, playbackAttempt]);

  /**
   * The server is back. Whatever this page was last stopped by the outage is
   * done again: the step that failed while loading a title or a search, or,
   * if the title had loaded and it was playback that died, the player —
   * restarted at the position it died at. Nothing is retried while a
   * television is playing this; the set has its own network.
   */
  useEffect(() => subscribeReconnect(() => {
    setReconnectTick((tick) => tick + 1);
    const retry = retryRef.current;
    if (retry) {
      retryRef.current = null;
      void retry();
      return;
    }
    const latest = latestRef.current;
    if (latest.playerError && latest.activeSource && !latest.castTargetId && !latest.castLost) {
      seekAfterLoadRef.current = errorPositionRef.current;
      errorPositionRef.current = 0;
      setPlaybackAttempt((attempt) => attempt + 1);
    }
  }), []);

  useEffect(() => {
    let cancelled = false;

    async function loadProviders() {
      try {
        const payload = await apiJson("/api/me/providers");
        if (cancelled) return;
        const providers = payload.providers || [];
        setAvailableProviders(providers);
        setProviderFilter((current) => (
          current !== "all" && !providers.some((provider) => provider.key === current)
            ? "all"
            : current
        ));
      } catch {
        if (!cancelled) {
          setAvailableProviders([]);
        }
      }
    }

    loadProviders();
    return () => {
      cancelled = true;
    };
  }, [reconnectTick]);

  useEffect(() => {
    if (!currentPlaybackPayload) {
      setResumeProgress(null);
      return;
    }

    let cancelled = false;
    async function loadUserState() {
      try {
        const [favoritesData, progressData] = await Promise.all([
          apiJson("/api/me/favorites"),
          apiJson("/api/me/progress"),
        ]);
        if (cancelled) return;
        setFavoriteEntries(favoritesData.favorites || []);
        const matchingProgress = (progressData.progress || []).find((entry) => (
          entry.providerKey === currentPlaybackPayload.providerKey
          && entry.itemUrl === currentPlaybackPayload.itemUrl
          && (entry.seasonUrl || null) === (currentPlaybackPayload.seasonUrl || null)
          && (entry.episodeLabel || null) === (currentPlaybackPayload.episodeLabel || null)
        ));
        setResumeProgress(matchingProgress || null);
      } catch {
        if (!cancelled) {
          setResumeProgress(null);
        }
      }
    }

    loadUserState();
    return () => {
      cancelled = true;
    };
  }, [currentPlaybackPayload]);

  // Another tab (or device) may star this title or clear its progress; keep the
  // heart and the resume point in step without a reload.
  useEffect(() => {
    function refreshLibraryState() {
      apiJson("/api/me/favorites")
        .then((data) => setFavoriteEntries(data.favorites || []))
        .catch(() => {});
      if (selectedItem) {
        fetchItemProgress(selectedItem.provider, selectedItem.url)
          .then(setItemProgressMap)
          .catch(() => {});
      }
    }
    const unsubscribeRealtime = subscribeRealtime((event) => {
      if (event.type === "favorites" || event.type === "progress") refreshLibraryState();
    });
    // Events sent during an outage were never heard, and the heart may have
    // been drawn from an error. Deliberately not the resume point: refetching
    // that mid-episode would seek the playhead back to it.
    const unsubscribeReconnect = subscribeReconnect(refreshLibraryState);
    return () => {
      unsubscribeRealtime();
      unsubscribeReconnect();
    };
  }, [selectedItem]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !activeSource || !resumeProgress || resumeProgress.isCompleted || positionClaimedRef.current) return undefined;

    const resumeAt = Math.max(0, (resumeProgress.positionSeconds || 0) - 30);
    if (resumeAt <= 0) return undefined;

    function doSeek() {
      if (Math.abs(video.currentTime - resumeAt) > 5) {
        video.currentTime = resumeAt;
      }
    }

    if (video.readyState >= 1) {
      doSeek();
      return undefined;
    }
    video.addEventListener("loadedmetadata", doSeek, { once: true });
    return () => video.removeEventListener("loadedmetadata", doSeek);
    // remoteMode: the element is a new one after the remote panel goes away.
  }, [resumeProgress, activeSource, remoteMode]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !currentPlaybackPayload || !activeSource) {
      return undefined;
    }

    async function syncProgress(event = "progress") {
      if (!Number.isFinite(video.duration) || video.duration <= 0) return;
      try {
        await apiJson("/api/me/progress", {
          method: "PUT",
          body: JSON.stringify({
            ...currentPlaybackPayload,
            durationSeconds: Math.floor(video.duration || 0),
            positionSeconds: Math.floor(video.currentTime || 0),
            sourceLabel: activeSource?.sourceLabel || currentPlaybackPayload.sourceLabel || null,
            event,
          }),
        });
      } catch {}
    }

    function handleTimeUpdate() {
      const now = Date.now();
      const timeLeft = video.duration - video.currentTime;

      // Media time stays accurate across pauses, seeking, playback speed
      // changes and iOS suspending background timers.
      const next = receiverHandlersRef.current.neighbours?.next;
      if (next && !promptDismissedRef.current) {
        const countdown = Math.ceil(timeLeft);
        setNextEpPrompt((prev) => {
          if (!Number.isFinite(countdown) || countdown > 120) return null;
          return prev?.countdown === countdown ? prev : { ...next, countdown };
        });
      }

      if (now - lastProgressSentRef.current < 15_000) return;
      lastProgressSentRef.current = now;
      void syncProgress("progress");
    }

    function handlePause() {
      void syncProgress("pause");
    }

    function handleEnded() {
      void syncProgress("ended");
      const { goToNeighbour, neighbours } = receiverHandlersRef.current;
      if (!promptDismissedRef.current && neighbours?.next) {
        void goToNeighbour(neighbours.next);
      }
    }

    function handleBeforeUnload() {
      void syncProgress("pause");
    }

    video.addEventListener("timeupdate", handleTimeUpdate);
    video.addEventListener("pause", handlePause);
    video.addEventListener("ended", handleEnded);
    window.addEventListener("beforeunload", handleBeforeUnload);

    return () => {
      if (!video.ended) void syncProgress("switch");
      video.removeEventListener("timeupdate", handleTimeUpdate);
      video.removeEventListener("pause", handlePause);
      video.removeEventListener("ended", handleEnded);
      window.removeEventListener("beforeunload", handleBeforeUnload);
    };
    // remoteMode: returning from the remote panel mounts a new <video>; bound
    // to the old one, nothing played here afterwards was ever saved.
  }, [currentPlaybackPayload, activeSource, itemDetail, episodes, selectedEpisode, selectedSeason, remoteMode]);

  /** The same identity rule as the phone app: one download per episode-and-source. */
  const downloadIdentityFor = useCallback(async () => {
    if (!selectedItem || !activeSource) return null;
    return downloadIdentity({
      providerKey: selectedItem.provider,
      itemUrl: selectedItem.url,
      seasonUrl: selectedSeason?.url || itemDetail?.seasonUrl || null,
      episodeLabel: selectedEpisode || null,
      sourceLabel: activeSource.sourceLabel || null,
    });
  }, [selectedItem, activeSource, selectedSeason, itemDetail, selectedEpisode]);

  const handleDownload = useCallback(async () => {
    if (download?.active) {
      // Stopping keeps every segment already fetched; the button turns into
      // "resume from N%". Losing 80% to a mis-tap is the old behaviour, and
      // it is the one thing this feature exists to not do.
      downloadAbortRef.current?.abort();
      return;
    }
    if (!activeSource) return;

    // The download takes the road playback proved passable. It always went
    // for the CDN first — but on a phone whose network cannot reach that
    // CDN, playback has already failed over to the proxy, and a download
    // aimed at the same dead host died the same death. Playback mode is the
    // live verdict; the host's record covers the next episode before it has
    // played. A download has no failover of its own, so it takes the proxy on
    // weaker evidence than the auto-pick reorders on.
    // A preferProxy source has no direct road from a browser at all (its CDN
    // 403s without a server-side Referer), so browserRoads leaves only the
    // proxy.
    const { directUrl: directDl, proxyUrl: proxyDl } = browserRoads(activeSource);
    const takeProxy = playbackMode === "proxy" || (directDl && hostPenalty(directDl) >= HOST_DOUBT);
    const url = takeProxy ? (proxyDl || directDl) : (directDl || proxyDl);
    if (!url) return;

    const id = await downloadIdentityFor();
    if (!id) return;

    // A finished download whose automatic save was swallowed: this click is a
    // real gesture, so save it now.
    if (download?.finished) {
      const saved = await saveFinishedDownload(id);
      if (saved) setDownload({ active: false, percent: 100, label: t.dlDone });
      return;
    }

    const controller = new AbortController();
    downloadAbortRef.current = controller;
    setDownload({ active: true, percent: download?.partial ?? 0, label: t.dlPreparing });

    const name = [
      itemDetail?.title || selectedItem?.title,
      selectedEpisode,
      activeSource.sourceLabel,
    ].filter(Boolean).join(" ");

    let lastPercent = download?.partial ?? 0;
    try {
      const result = await downloadStream({
        id,
        url,
        fileName: name,
        signal: controller.signal,
        onProgress: ({ phase, done, total, bytes }) => {
          if (phase === "playlist") {
            setDownload({ active: true, percent: 0, label: t.dlPreparing });
            return;
          }
          if (phase === "assembling") {
            setDownload({ active: true, percent: 100, label: t.dlAssembling });
            return;
          }
          const percent = total ? Math.round((done / total) * 100) : 0;
          lastPercent = percent;
          setDownload({
            active: phase !== "done",
            percent,
            label: `${percent}% · ${(bytes / 1048576).toFixed(0)} MB`,
          });
        },
      });
      setDownload({
        active: false,
        percent: 100,
        label: result.removedSeconds
          ? t.dlDoneNoAds.replace("{s}", Math.round(result.removedSeconds))
          : t.dlDone,
      });
    } catch (error) {
      if (error?.name === "AbortError") {
        // Not a failure and not gone: the partial sits in storage, and saying
        // so beside the resume percentage is the promise that it does.
        setDownload({ active: false, percent: lastPercent, partial: lastPercent,
          label: t.dlPaused.replace("{p}", lastPercent) });
      } else {
        // Never trust the shape of what was thrown: Safari's IndexedDB has
        // rejected with a literal null, and reading .message off it here
        // crashed the very handler that would have shown the failure —
        // leaving the button stuck on "Preparing…" forever.
        setDownload({ active: false, percent: 0, partial: lastPercent,
          error: error?.message || String(error) || "Download failed" });
      }
    } finally {
      downloadAbortRef.current = null;
    }
  }, [download, activeSource, playbackMode, itemDetail, selectedItem, selectedEpisode, downloadIdentityFor, t]);

  // Switching source or episode stops the transfer but keeps its storage, then
  // asks what is already on disk for the new one — so coming back to a
  // half-downloaded source greets you with "resume from N%", including after a
  // full page reload.
  useEffect(() => {
    downloadAbortRef.current?.abort();
    setDownload(null);
    let stale = false;
    (async () => {
      const id = await downloadIdentityFor();
      if (!id || stale) return;
      const partial = await partialDownload(id);
      if (stale || !partial) return;
      setDownload(partial.finished
        ? { active: false, percent: 100, finished: true, label: t.dlSaveAgain }
        : { active: false, percent: partial.percent, partial: partial.percent,
            label: t.dlPaused.replace("{p}", partial.percent) });
    })();
    return () => { stale = true; };
  }, [activeSource, downloadIdentityFor, t]);

  // Builds the scrub-preview stream. Kept here because App owns hls.js and the
  // ad filter — the preview must use the *same* filter or its timeline would be
  // offset from the main one by the stripped ad seconds.
  const createPreview = useCallback((video) => {
    if (!activeSource) return null;
    const { directUrl, proxyUrl } = browserRoads(activeSource);
    const url = playbackMode === "proxy" ? (proxyUrl || directUrl) : (directUrl || proxyUrl);
    if (!url) return null;

    if (Hls.isSupported()) {
      const hls = new Hls({
        pLoader: createAdFilterLoader(Hls, () => {}),
        // Preview only ever seeks, so keep it from buffering ahead.
        maxBufferLength: 4,
        maxMaxBufferLength: 6,
        backBufferLength: 0,
        startLevel: 0,
      });
      hls.loadSource(url);
      hls.attachMedia(video);
      return () => { try { hls.destroy(); } catch { /* already destroyed */ } };
    }

    if (video.canPlayType("application/vnd.apple.mpegurl")) {
      video.src = url;
      return () => { video.removeAttribute("src"); video.load(); };
    }
    return null;
  }, [activeSource, playbackMode]);

  const episodeNeighbours = useMemo(() => {
    if (itemDetail?.mediaType !== "tv" || !episodes.length) return { prev: null, next: null };
    const index = episodes.indexOf(selectedEpisode);
    if (index === -1) return { prev: null, next: null };

    const prev = index > 0 ? { episode: episodes[index - 1], season: null, label: episodes[index - 1] } : null;
    if (index < episodes.length - 1) {
      const label = episodes[index + 1];
      return { prev, next: { episode: label, season: null, label } };
    }

    // Last episode of a season-based show rolls over into the next season.
    if (hasSeasonList(itemDetail)) {
      const seasonIndex = itemDetail.seasons.findIndex((season) => season.url === selectedSeason?.url);
      const nextSeason = itemDetail.seasons[seasonIndex + 1];
      if (seasonIndex !== -1 && nextSeason) {
        return { prev, next: { episode: null, season: nextSeason, label: nextSeason.label } };
      }
    }
    return { prev, next: null };
  }, [itemDetail, episodes, selectedEpisode, selectedSeason]);

  // What the television needs to be told, kept where the player effect can read
  // it without depending on it. Naming these as dependencies would restart the
  // set every time a progress ping came back with a new record.
  castStateRef.current = {
    play: cast.play,
    payload: currentPlaybackPayload,
    resume: resumeProgress,
    nextEpisodeLabel: episodeNeighbours?.next?.label || null,
    prevEpisodeLabel: episodeNeighbours?.prev?.label || null,
    // What the receiver last said it was doing — a source switch mid-episode
    // reads its position from here so the picture carries straight on.
    targetState: cast.target?.state ?? null,
  };

  // The remote follows the receiver's episode. Skipping on the set — from
  // this remote, another one, or the set's own controls — used to leave this
  // page highlighting the episode it had sent, its source list and its
  // "play here" both for an episode nobody was watching any more. Only a
  // *change* in what the receiver reports is followed, never a difference:
  // right after this page sends an episode the set still reports the old one
  // for a moment, and chasing that would undo the press. Nothing is sent —
  // loading the episode's sources without a gesture never arms a cast.
  const targetItemUrl = cast.target?.state?.itemUrl || null;
  const targetEpisode = cast.target?.state?.episodeLabel || null;
  const followedRef = useRef({ itemUrl: null, episode: null });
  useEffect(() => {
    // A receiver between episodes reports nothing for a moment — the web one
    // has no player while the next episode's sources load — and that gap is
    // not a change of title, or the episode after it is never followed.
    if (!targetItemUrl) return;
    const previous = followedRef.current;
    followedRef.current = { itemUrl: targetItemUrl, episode: targetEpisode };
    if (previous.itemUrl !== targetItemUrl) return;
    if (!targetEpisode || previous.episode === targetEpisode) return;
    if (!itemDetail || selectedItem?.url !== targetItemUrl) return;
    if (targetEpisode === selectedEpisode || !episodes.includes(targetEpisode)) return;
    if (castSendState === "armed") return;
    void loadEpisodeSources(
      itemDetail.provider,
      episodeSourceUrl(),
      targetEpisode,
      itemDetail.title,
      itemDetail.mediaType,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetItemUrl, targetEpisode]);

  // ── the receiver role: this tab can be driven like a television ──────────
  // Who is holding this tab's remote right now, for the on-screen badge. A
  // controller that goes quiet for a while is no longer visibly in charge.
  const [controlledBy, setControlledBy] = useState(null);
  const controlledByRef = useRef(null);
  controlledByRef.current = controlledBy;
  useEffect(() => {
    if (!controlledBy) return undefined;
    const timer = window.setTimeout(() => setControlledBy(null), 12_000);
    return () => window.clearTimeout(timer);
  }, [controlledBy]);

  // Confirmation that "stop remote control" took, shown briefly where the
  // fullscreen hint appears. The action itself is silent — the badge just
  // disappears — and silence after a press reads as a broken button.
  const [detachedNote, setDetachedNote] = useState(false);
  useEffect(() => {
    if (!detachedNote) return undefined;
    const timer = window.setTimeout(() => setDetachedNote(false), 6_000);
    return () => window.clearTimeout(timer);
  }, [detachedNote]);
  const handleDetach = () => {
    detachReceiver();
    setControlledBy(null);
    setImmersive(false);
    setDetachedNote(true);
  };

  /**
   * Whether this tab is showing the handed-over video edge to edge.
   *
   * A title arriving from another device means someone across the room chose
   * this screen to *watch on* — a video playing inside the page layout, rail
   * and topbar and all, is not that. Entered automatically on a remote play
   * and toggleable from the remote's fullscreen button.
   *
   * The viewport layout is the guaranteed floor; *browser* fullscreen sits on
   * top of it, taken wherever the rules allow. A remote command is not a
   * local gesture, and without one a browser refuses requestFullscreen — so
   * entering immersive merely *attempts* it (television browsers and webviews
   * are often lenient), and failing that, the first tap anywhere on the
   * immersive screen is spent on finishing the job rather than on whatever it
   * landed on. Leaving needs no gesture at all, so the remote's toggle-off
   * always collapses browser fullscreen too.
   */
  const [immersive, setImmersive] = useState(false);
  const playerCardRef = useRef(null);
  // A remote play tears the old source down before the new one is up, and the
  // moment of no-source in between must not read as "playback over" — that
  // was exactly the moment the immersive layout used to be torn down when a
  // hand-over landed on a page already playing something else.
  const remotePlayPendingRef = useRef(false);
  // Whether the browser itself is fullscreen — read from the document, since
  // the person can enter and leave it (Esc) without going through us.
  const [realFullscreen, setRealFullscreen] = useState(false);
  useEffect(() => {
    const onChange = () => setRealFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", onChange);
    document.addEventListener("webkitfullscreenchange", onChange);
    return () => {
      document.removeEventListener("fullscreenchange", onChange);
      document.removeEventListener("webkitfullscreenchange", onChange);
    };
  }, []);
  // The upgrade tap has to be discovered somehow: the hint names it for a few
  // seconds each time immersive comes up, and vanishes for good the moment
  // browser fullscreen actually lands.
  const [fsHint, setFsHint] = useState(false);
  useEffect(() => {
    if (!immersive || realFullscreen) {
      setFsHint(false);
      return undefined;
    }
    if (!(document.fullscreenEnabled || document.webkitFullscreenEnabled)) return undefined;
    setFsHint(true);
    const timer = window.setTimeout(() => setFsHint(false), 8_000);
    return () => window.clearTimeout(timer);
  }, [immersive, realFullscreen]);
  useEffect(() => {
    if (activeSource) {
      remotePlayPendingRef.current = false;
      return;
    }
    if (!remotePlayPendingRef.current) setImmersive(false);
  }, [activeSource]);
  useEffect(() => {
    if (!immersive) {
      if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
      return undefined;
    }
    document.body.classList.add("has-immersive-player");

    const tryBrowserFullscreen = () => {
      const el = playerCardRef.current;
      if (!el || document.fullscreenElement) return;
      try {
        const attempt = el.requestFullscreen?.() ?? el.webkitRequestFullscreen?.();
        attempt?.catch?.(() => { /* no gesture yet — the first tap will finish it */ });
      } catch { /* same */ }
    };
    tryBrowserFullscreen();

    // The upgrade tap. Captured at the document so the player never sees it:
    // a tap spent on entering fullscreen must not also pause the film. Taps
    // on real controls are left alone — reaching for the exit button has to
    // press the exit button, not vanish into a fullscreen request. Only wired
    // where element fullscreen exists at all (an iPhone has none), or every
    // tap on the picture would be eaten for nothing.
    const canFullscreen = document.fullscreenEnabled || document.webkitFullscreenEnabled;
    const upgrade = (event) => {
      if (document.fullscreenElement) return;
      if (event.target.closest?.("button, input, a, select, [role=button]")) return;
      event.stopPropagation();
      event.preventDefault?.();
      tryBrowserFullscreen();
    };
    if (canFullscreen) document.addEventListener("click", upgrade, true);

    // A television remote's OK button arrives as a keydown, not a click —
    // Enter, on every TV browser seen so far — so the same upgrade rides it.
    // Only Enter: the player's own shortcuts (K, F, space…) must keep working
    // while immersive, and Enter is the one key the player does not use.
    const upgradeKey = (event) => {
      if (event.key !== "Enter" || document.fullscreenElement) return;
      if (event.target.closest?.("button, input, a, select, [role=button]")) return;
      upgrade(event);
    };
    if (canFullscreen) document.addEventListener("keydown", upgradeKey, true);

    const onKey = (event) => { if (event.key === "Escape") setImmersive(false); };
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.classList.remove("has-immersive-player");
      if (canFullscreen) {
        document.removeEventListener("click", upgrade, true);
        document.removeEventListener("keydown", upgradeKey, true);
      }
      window.removeEventListener("keydown", onKey);
      if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
    };
  }, [immersive]);

  // Rotating a playing phone must land with the player in view. The rotation
  // reflows the page — the portrait layout is much taller than landscape —
  // and the browser's scroll anchoring lands wherever that math says, which
  // in the field left the player mostly scrolled under the sticky topbar:
  // its visible sliver sat exactly in the bar's shadow, so every control was
  // physically covered and taps died on the bar instead. Only while actually
  // watching — someone reading the episode list mid-rotation keeps their
  // place.
  useEffect(() => {
    const query = window.matchMedia("(orientation: portrait)");
    const onFlip = () => {
      const video = videoRef.current;
      const card = playerCardRef.current;
      if (!video || video.paused || !card) return;
      window.requestAnimationFrame(() => {
        const topbar = document.querySelector(".usr-topbar");
        const offset = (topbar?.offsetHeight || 0) + 8;
        const top = card.getBoundingClientRect().top + window.scrollY - offset;
        window.scrollTo({ top: Math.max(0, top) });
      });
    };
    query.addEventListener("change", onFlip);
    return () => query.removeEventListener("change", onFlip);
  }, []);

  // The loader's watchdog rides the media clock, because the media clock is
  // the one thing a hidden tab keeps. With the video in a Picture-in-Picture
  // window and the page buried behind another window, browsers throttle the
  // page's timers — and hls.js fills its buffer from a timer. The picture
  // kept playing off the buffered minutes, the buffer quietly stopped
  // growing, and ten minutes later playback died until the person switched
  // back to the window. `timeupdate` fires from the media pipeline for as
  // long as anything plays, throttled or not: when the buffer has stopped
  // growing and is running low, a startLoad() kick restarts the loader.
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !activeSource || castTargetId || cast.lost) return undefined;
    let lastEnd = 0;
    let lastGrowthAt = Date.now();
    const bufferedEnd = () => (video.buffered.length ? video.buffered.end(video.buffered.length - 1) : 0);
    const kickIfStalled = (force) => {
      const hls = hlsRef.current;
      if (!hls) return;
      const now = Date.now();
      const end = bufferedEnd();
      if (end > lastEnd + 0.5) {
        lastEnd = end;
        lastGrowthAt = now;
        return;
      }
      const ahead = end - video.currentTime;
      const quiet = now - lastGrowthAt;
      if ((force && quiet > 4_000 && ahead < 300) || (quiet > 10_000 && ahead < 90)) {
        lastGrowthAt = now;
        try { hls.startLoad(video.currentTime); } catch { /* not attached yet */ }
      }
    };
    const onTime = () => kickIfStalled(false);
    // Coming back to the window gets an eager kick, so nobody has to wait
    // out the low-buffer threshold staring at a frozen frame.
    const onVisible = () => { if (!document.hidden) kickIfStalled(true); };
    video.addEventListener("timeupdate", onTime);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      video.removeEventListener("timeupdate", onTime);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [activeSource, castTargetId, cast.lost]);

  // Transitions are announced the moment they happen, not on the heartbeat:
  // the person holding the remote pressed the button and is watching *their*
  // screen for the answer. The heartbeat stays as the position ticker.
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !activeSource || castTargetId || cast.lost) return undefined;
    const names = ["play", "playing", "pause", "seeked", "waiting", "ended", "durationchange", "loadedmetadata"];
    const onTransition = () => announceNow();
    for (const name of names) video.addEventListener(name, onTransition);
    return () => {
      for (const name of names) video.removeEventListener(name, onTransition);
    };
  }, [activeSource, castTargetId, cast.lost]);

  const receiverHandlersRef = useRef({});
  receiverHandlersRef.current = {
    goToNeighbour,
    handleSelectItem,
    neighbours: episodeNeighbours,
    sourceLabel: activeSource?.sourceLabel || null,
  };

  // Another device handed a title to this browser, the way a phone hands one
  // to a television. Applied in-app rather than by reloading, so the socket —
  // and with it this receiver role — stays up. If the browser's autoplay
  // policy refuses the un-gestured start, the page is left on the episode
  // with its play button up, which is as far as a web page is allowed to go.
  const applyPlayRequest = (playback) => {
    if (!playback?.itemUrl || !playback?.provider) return;
    // A page holding some other device's remote is still a valid target:
    // being told to play *here* means putting that remote down first —
    // walking away, not stopping what the other device is showing. Without
    // this, the player effect defers to the held target and the command
    // lands as a detail page with nothing playing.
    if (castTargetId) cast.disconnect();
    // Start where the sender said. A video moved here mid-episode carries its
    // position, and so does a source switch on the episode already showing;
    // left to this page's own resume point the picture jumped back to the
    // last progress save less its thirty-second rewind. Zero means the
    // sender had nothing better, and the usual resume applies.
    seekAfterLoadRef.current = Math.max(0, Number(playback.positionMs) || 0) / 1000;
    // Chosen from across the room as the screen to watch on: fill it.
    remotePlayPendingRef.current = true;
    setImmersive(true);
    void receiverHandlersRef.current.handleSelectItem(
      {
        url: playback.itemUrl,
        provider: playback.provider,
        title: playback.title || "",
        mediaType: "unknown",
        posterUrl: playback.posterUrl || "",
      },
      playback.episodeUrl || null,
      playback.episodeLabel || null,
      true,
      // Not a gesture of this page's user: must not arm a cast send, or a
      // browser that happens to hold a television's remote would forward the
      // title onward instead of playing it.
      false,
    );
  };
  const applyPlayRef = useRef(applyPlayRequest);
  applyPlayRef.current = applyPlayRequest;

  // A play that arrived while this page was not mounted: the portal shell
  // accepted it, stashed it, and navigated here. Honour it now.
  useEffect(() => {
    const pending = consumePlayRequest();
    if (pending?.playback) {
      applyPlayRef.current(pending.playback);
      setControlledBy(pending.fromName || null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useBrowserReceiver({
    // Holding a remote — even one whose device just blinked off the list —
    // means nothing is playing *here*, and announcing this tab's empty video
    // element as a receiver would put a phantom device in every picker.
    active: Boolean(activeSource) && !castTargetId && !cast.lost,
    getState: () => {
      const video = videoRef.current;
      const payload = castStateRef.current.payload;
      const handlers = receiverHandlersRef.current;
      if (!video || !payload) return null;
      return {
        provider: payload.providerKey,
        itemUrl: payload.itemUrl,
        title: payload.title,
        subtitle: handlers.sourceLabel,
        posterUrl: payload.posterUrl,
        episodeLabel: payload.episodeLabel,
        positionMs: Math.round((video.currentTime || 0) * 1000),
        durationMs: Math.round((Number.isFinite(video.duration) ? video.duration : 0) * 1000),
        paused: video.paused,
        buffering: video.readyState < 3 && !video.paused,
        hasNext: Boolean(handlers.neighbours?.next),
        hasPrevious: Boolean(handlers.neighbours?.prev),
        // Who is driving, so a second remote holding this device can see the
        // first one's hand on it. Follows the badge's own 12-second fade.
        controlledBy: controlledByRef.current,
      };
    },
    onCommand: (command, fromName) => {
      // Being driven should be visible on the driven screen: the badge names
      // whoever is holding the remote, and fades once they go quiet.
      setControlledBy(fromName || null);
      const video = videoRef.current;
      const handlers = receiverHandlersRef.current;
      switch (command.action) {
        case "pause":
          video?.pause();
          break;
        case "resume":
          void video?.play().catch(() => {});
          break;
        case "seek":
          if (video) video.currentTime = Math.max(0, (command.positionMs || 0) / 1000);
          break;
        case "next":
          if (handlers.neighbours?.next) void handlers.goToNeighbour(handlers.neighbours.next);
          break;
        case "previous":
          if (handlers.neighbours?.prev) void handlers.goToNeighbour(handlers.neighbours.prev);
          break;
        case "stop": {
          if (video) {
            video.onerror = null;
            video.pause();
            hlsRef.current?.destroy();
            hlsRef.current = null;
            video.removeAttribute("src");
            video.load();
          }
          setActiveSource(null);
          remotePlayPendingRef.current = false;
          setImmersive(false);
          break;
        }
        case "fullscreen":
          setImmersive((value) => !value);
          break;
        case "play":
          applyPlayRef.current(command.playback || {});
          break;
        default:
          break;
      }
    },
  });

  // ── watch-panel rows ────────────────────────────────────────
  // WatchPanels stays presentational, so the progress bookkeeping and the two
  // provider-specific TV shapes are resolved into plain rows here.
  const seasonOptions = useMemo(() => {
    const seasons = hasSeasonList(itemDetail)
      ? itemDetail.seasons || []
      : [];
    return seasons.map((season) => {
      const status = getSeasonStatus(season.url, itemProgressMap);
      const mark = status === "pill-completed" ? "✓ " : status === "pill-in-progress" ? "▸ " : "";
      return { url: season.url, label: season.label, optionLabel: `${mark}${season.label}` };
    });
  }, [itemDetail, itemProgressMap]);

  // ── external subtitles (OpenSubtitles, for providers that can name the
  // film — VidSrc) ───────────────────────────────────────────────────────────
  // Asked for per episode, not per source: mirrors of one episode share its
  // subtitles. The file itself is fetched only when a track is picked, with
  // the bearer header, and handed to the player as a blob URL — a <track>
  // cannot send the header and /api/subtitles/file does not take a query
  // token.
  const subtitleRequest = useMemo(() => {
    if (!activeSource || !itemDetail?.provider) return null;
    if (itemDetail.mediaType === "movie") {
      const url = selectedItem?.url;
      return url ? { provider: itemDetail.provider, url } : null;
    }
    const seasonUrl = selectedSeason?.url || itemDetail.seasonUrl || selectedItem?.url;
    return seasonUrl && selectedEpisode
      ? { provider: itemDetail.provider, url: seasonUrl, episode: selectedEpisode }
      : null;
  }, [Boolean(activeSource), itemDetail, selectedItem?.url, selectedSeason?.url, selectedEpisode]);
  const subtitleQuery = subtitleRequest ? toQuery(subtitleRequest) : "";
  const [externalSubtitles, setExternalSubtitles] = useState([]);
  const subtitleBlobsRef = useRef([]);

  useEffect(() => {
    const revoke = () => {
      for (const href of subtitleBlobsRef.current) URL.revokeObjectURL(href);
      subtitleBlobsRef.current = [];
    };
    if (!subtitleQuery) {
      setExternalSubtitles([]);
      return revoke;
    }
    let cancelled = false;
    apiJson(`/api/subtitles?${subtitleQuery}`)
      .then((body) => {
        if (cancelled) return;
        setExternalSubtitles((body?.tracks || []).map((track) => ({ ...track, src: null })));
      })
      // No subtitles is a fine answer; it must never get in the way of playback.
      .catch(() => { if (!cancelled) setExternalSubtitles([]); });
    return () => {
      cancelled = true;
      setExternalSubtitles([]);
      revoke();
    };
  }, [subtitleQuery]);

  const requestSubtitle = useCallback(async (id) => {
    const track = externalSubtitles.find((item) => item.id === id);
    if (!track || track.src || track.loading) return;
    setExternalSubtitles((list) => list.map((item) => (item.id === id ? { ...item, loading: true } : item)));
    try {
      const response = await apiFetch(track.url);
      if (!response.ok) throw new Error(`Subtitle request failed (${response.status})`);
      const href = URL.createObjectURL(new Blob([await response.text()], { type: "text/vtt" }));
      subtitleBlobsRef.current.push(href);
      setExternalSubtitles((list) => list.map((item) => (item.id === id ? { ...item, src: href, loading: false } : item)));
    } catch {
      setExternalSubtitles((list) => list.map((item) => (item.id === id ? { ...item, loading: false } : item)));
    }
  }, [externalSubtitles]);

  const activeSeasonUrl = SEASONED_PROVIDERS.has(itemDetail?.provider)
    ? (selectedSeason?.url || itemDetail?.seasonUrl || null)
    : (itemDetail?.seasonUrl || null);

  const episodeRows = useMemo(() => {
    if (itemDetail?.mediaType !== "tv") return [];
    return episodes.map((label) => {
      const progress = itemProgressMap[progressKey(activeSeasonUrl, label)];
      const remaining = progress && !progress.isCompleted
        ? Math.max(0, (progress.durationSeconds || 0) - (progress.positionSeconds || 0))
        : 0;
      return {
        label,
        // Only worth showing once there is more than a minute left to resume.
        title: remaining > 60
          ? t.timeLeft.replace("{t}", t.minutesShort.replace("{n}", Math.round(remaining / 60)))
          : "",
        isActive: selectedEpisode === label,
        isCompleted: !!progress?.isCompleted,
        percent: progress?.isCompleted ? 100 : (progress?.progressPercent || 0),
      };
    });
  }, [itemDetail, episodes, activeSeasonUrl, selectedEpisode, itemProgressMap, t]);

  const sourceRows = useMemo(() => sources.map((source) => ({
    key: sourceKey(source),
    source,
    label: source.sourceLabel,
    duration: formatSourceDuration(source.durationSeconds, t),
    mode: getSourcePlaybackMode(source, activeSource, playbackMode),
    // Ads found in this source's playlist, which the filter strips before it
    // reaches the player. It is a property of the source, so it belongs on the
    // row: it is one of the two things worth knowing when picking between
    // twenty of them, and it was only ever shown for the one already playing —
    // which is too late to be a reason to choose it.
    adSeconds: source.adSeconds || 0,
  })), [sources, activeSource, playbackMode, t]);

  const showRail = itemDetail?.mediaType === "tv" && (episodeRows.length > 0 || seasonOptions.length > 0);

  /**
   * Which URL an episode is fetched against. Only movieffm splits a series
   * into seasons and answers with `seasonUrl`; every other provider returns a
   * single `detailUrl`. Naming the exceptions meant each new provider silently
   * passed `undefined` and the request went out without a sourceUrl at all, so
   * this asks what the detail actually carries.
   */
  function episodeSourceUrl() {
    return selectedSeason?.url || itemDetail?.seasonUrl || itemDetail?.detailUrl;
  }

  function handleSelectEpisodeLabel(label) {
    setCastSendState("armed");
    if (!itemDetail) return;
    loadEpisodeSources(
      itemDetail.provider,
      episodeSourceUrl(),
      label,
      itemDetail.title,
      itemDetail.mediaType,
    );
  }

  async function goToNeighbour(target) {
    if (!target || !itemDetail) return;
    setCastSendState("armed");
    if (target.episode) {
      await loadEpisodeSources(
        itemDetail.provider,
        episodeSourceUrl(),
        target.episode,
        itemDetail.title,
        itemDetail.mediaType,
      );
    } else if (target.season) {
      await handleSelectSeason(target.season);
    }
  }

  async function handleTriggerNextEpisode(prompt) {
    if (!itemDetail) return;

    const request = sourcesAbortRef.current;
    promptDismissedRef.current = true;
    setNextEpPrompt(null);
    // Mark current episode as watched (100%) before switching
    if (currentPlaybackPayload) {
      const video = videoRef.current;
      const duration =
        video?.duration && !Number.isNaN(video.duration) && video.duration > 0
          ? Math.floor(video.duration)
          : 7200;
      
      const key = progressKey(
        currentPlaybackPayload.seasonUrl || null,
        currentPlaybackPayload.episodeLabel || null,
      );

      try {
        const data = await apiJson("/api/me/progress", {
          method: "PUT",
          body: JSON.stringify({
            ...currentPlaybackPayload,
            durationSeconds: duration,
            positionSeconds: duration,
            event: "ended",
          }),
        });
        if (request?.signal.aborted) return;
        const entry = data?.progress || {
          seasonUrl: currentPlaybackPayload.seasonUrl || "",
          episodeLabel: currentPlaybackPayload.episodeLabel || "",
          durationSeconds: duration,
          positionSeconds: duration,
          progressPercent: 100,
          isCompleted: true,
          lastWatchedAt: new Date().toISOString(),
        };
        setItemProgressMap((prev) => ({ ...prev, [key]: entry }));
      } catch (err) {
        console.error("Failed to mark as watched during auto-play:", err);
      }
    }

    if (!request?.signal.aborted) await goToNeighbour(prompt);
  }

  // Restore state from URL on initial load
  useEffect(() => {
    if (restoredFromUrlRef.current) return;
    restoredFromUrlRef.current = true;
    const raw = new URLSearchParams(window.location.search).get("v");
    if (!raw) return;
    const state = decodeViewState(raw);
    if (!state?.url || !state?.provider) return;
    const fromUser = appNavigatedOnce;
    appNavigatedOnce = true;
    handleSelectItem(
      { url: state.url, provider: state.provider, title: state.title, mediaType: state.mediaType, posterUrl: state.posterUrl },
      state.seasonUrl,
      state.episode,
      state.exact,
      fromUser,
    );
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Keep URL in sync with current item / season / episode
  useEffect(() => {
    if (!selectedItem || detailLoading) return;
    const v = encodeViewState({
      provider: selectedItem.provider,
      url: selectedItem.url,
      title: selectedItem.title,
      mediaType: selectedItem.mediaType,
      posterUrl: selectedItem.posterUrl,
      seasonUrl: selectedSeason?.url,
      episode: selectedEpisode,
      // Exact, because this describes what is open right now: reloading the
      // page, or sharing the address, should land back here and not somewhere
      // progress happens to point.
      exact: true,
    });
    history.replaceState(history.state, "", v ? `?v=${v}` : window.location.pathname);
  }, [selectedItem, selectedSeason, selectedEpisode, detailLoading]);

  // The detail view's exits used to leave the hls.js instance sitting in its
  // ref, fully loaded — Media Source buffers, tick timers, in-flight segment
  // fetches — until the next title happened to replace it. With the buffer
  // target raised to the browser's quota, "until the next title" means up to
  // ~150 MB held, and the network still filling it, while someone reads a
  // search list. The element unmounts with the view; the instance must not
  // outlive it.
  function teardownPlayback() {
    const video = videoRef.current;
    if (video) {
      video.onerror = null;
      video.pause();
      video.removeAttribute("src");
      video.load();
    }
    hlsRef.current?.destroy();
    hlsRef.current = null;
    setHlsInstance(null);
    setAdCuts([]);
  }

  // The portal's brand mark and its Browse tab both link to "/", the route this
  // page already occupies, so React Router re-renders it instead of remounting
  // and the watch view would stay open. The ?v= URL is written with
  // history.replaceState, which the router never sees, so the only reliable
  // signal that the user asked for home is a fresh location key on "/" with no
  // item encoded in the router's own search string.
  const homeNavKeyRef = useRef(location.key);
  useEffect(() => {
    if (location.key === homeNavKeyRef.current) return;
    homeNavKeyRef.current = location.key;
    if (location.pathname !== "/") return;
    if (new URLSearchParams(location.search).get("v")) return;
    handleGoHome();
  }, [location]); // eslint-disable-line react-hooks/exhaustive-deps

  // Item details, progress and season lists can resolve in any order.
  // Only the latest navigation may start a new source stream.
  function beginNavigation() {
    sourcesAbortRef.current?.abort();
    retryRef.current = null;
    renewSourcesRef.current = null;
    setDetailLoading(false);
    setSourcesLoading(false);
    setGoneItem(null);
    setPlayerError("");
    setPlayerNotice("");
    setError("");
    setNextEpPrompt(null);
    promptDismissedRef.current = false;
    setResumeProgress(null);
    return ++navigationRef.current;
  }

  function leaveItem() {
    beginNavigation();
    teardownPlayback();
    setSelectedItem(null);
    setItemDetail(null);
    setEpisodes([]);
    setSelectedSeason(null);
    setSelectedEpisode("");
    setSources([]);
    setActiveSource(null);
    setPlaybackMode("");
    history.replaceState(history.state, "", window.location.pathname);
  }

  function handleGoHome() {
    leaveItem();
    searchRequestIdRef.current++;
    lastSearchQueryRef.current = "";
    setPendingSearchProviders([]);
    setResults([]);
    setQuery("");
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  async function handleSearch(event) {
    event.preventDefault();
    if (!query.trim()) return;
    const providerNames = providerFilter === "all" ? availableProviders.map((provider) => provider.key) : [providerFilter];
    if (providerNames.length === 0) {
      // The list is also empty when it could not be fetched; the offline
      // banner is up in that case, and this should not contradict it.
      setError(isOnline() ? "No providers are enabled for this account." : t.offlineFetch);
      return;
    }
    event.currentTarget.elements.namedItem("q")?.blur();
    leaveItem();
    window.scrollTo({ top: 0 });
    runProviderSearch(query.trim(), providerNames, { fresh: true });
  }

  /**
   * The provider filter is a lens over what has already been fetched, not a
   * reason to fetch it again. Narrowing to a provider whose results are on
   * screen re-queries nothing; widening — to "all", or to a provider the
   * current search never asked — fetches only the providers that are missing
   * and leaves every cached group exactly where it was. Only the Search
   * button itself starts over.
   */
  function handleProviderFilter(option) {
    setProviderFilter(option);
    const searchedQuery = lastSearchQueryRef.current;
    // Nothing searched yet, or the box has moved on from what the cached
    // results answer: the filter only scopes the next search.
    if (!searchedQuery || searchedQuery !== query.trim()) return;
    const have = new Set(resultsRef.current.map((group) => group.provider));
    const pending = new Set(pendingSearchRef.current);
    const wanted = option === "all" ? availableProviders.map((provider) => provider.key) : [option];
    const missing = wanted.filter((provider) => !have.has(provider) && !pending.has(provider));
    if (missing.length) runProviderSearch(searchedQuery, missing, { fresh: false });
  }

  function runProviderSearch(searchQuery, providerNames, { fresh }) {
    const requestId = fresh ? searchRequestIdRef.current + 1 : searchRequestIdRef.current;
    searchRequestIdRef.current = requestId;
    lastSearchQueryRef.current = searchQuery;
    retryRef.current = null;
    setError("");
    if (fresh) {
      setPendingSearchProviders(providerNames);
      setResults(providerNames.map((provider) => ({ provider, items: [] })));
    } else {
      // Topping up: the groups already fetched stay untouched, the new ones
      // join them with a spinner each.
      setPendingSearchProviders((current) => [...current, ...providerNames]);
      setResults((current) => [
        ...current.filter((group) => !providerNames.includes(group.provider)),
        ...providerNames.map((provider) => ({ provider, items: [] })),
      ]);
    }
    const errors = [];
    let finished = 0;
    let hasAnyResults = false;
    let diedOffline = false;

    providerNames.forEach(async (providerName) => {
      const controller = new AbortController();
      // The server gives each site 8 s per request and movieffm makes two
      // rounds of them, so a deadline under ~17 s cut off answers that were
      // on their way. Past this the site is not coming back.
      const timeoutId = setTimeout(() => controller.abort(), 20_000);
      try {
        const data = await apiJson(`/api/search?${toQuery({ q: searchQuery, provider: providerName })}`, { signal: controller.signal });
        if (searchRequestIdRef.current !== requestId) return;
        const nextGroup = data.results?.[0] || { provider: providerName, items: [] };
        if ((nextGroup.items || []).length > 0) {
          hasAnyResults = true;
        }
        setResults((current) => current.map((group) => (
          group.provider === providerName ? { provider: providerName, items: nextGroup.items || [] } : group
        )));
      } catch (searchError) {
        if (searchRequestIdRef.current !== requestId) return;
        // Our own deadline surfaces as a bare AbortError ("signal is aborted
        // without reason"), which tells nobody anything.
        errors.push(controller.signal.aborted ? t.searchTimedOut : searchError.message);
        if (isOfflineError(searchError)) diedOffline = true;
        setResults((current) => current.map((group) => (
          group.provider === providerName ? { provider: providerName, items: [] } : group
        )));
      } finally {
        clearTimeout(timeoutId);
        if (searchRequestIdRef.current !== requestId) return;
        finished += 1;
        setPendingSearchProviders((current) => current.filter((provider) => provider !== providerName));
        if (finished === providerNames.length) {
          if (errors.length > 0 && !hasAnyResults) {
            setError(errors[0]);
            if (diedOffline) {
              retryRef.current = () => runProviderSearch(searchQuery, providerNames, { fresh });
            }
          }
        }
      }
    });
  }

  async function fetchItemProgress(providerKey, itemUrl) {
    try {
      const data = await apiJson(`/api/me/progress?${toQuery({ providerKey, itemUrl })}`);
      return buildProgressMap(data.progress || []);
    } catch {
      return {};
    }
  }

  async function saveSourcePreference(source) {
    if (!selectedItem || !source?.sourceLabel) return;
    const title = itemDetail?.title || selectedItem.title;
    const mediaType = itemDetail?.mediaType || selectedItem.mediaType || "unknown";
    try {
      await apiJson("/api/me/source-preference", {
        method: "POST",
        body: JSON.stringify({
          providerKey: selectedItem.provider,
          mediaType,
          title,
          sourceLabel: source.sourceLabel,
        }),
      });
    } catch {}
  }

  /**
   * Decides which of the arriving sources to play, for both the movie and the
   * episode path — one object rather than two copies, because the copies had
   * already drifted apart once and the rule they encode is the same rule.
   *
   * Sources stream in as each probe finishes, so this has to choose without
   * knowing what is still coming. It waits, briefly, for two different reasons:
   * a short grace for a consensus runtime to form, and a longer one for a saved
   * preference that might still be in flight.
   */
  function createSourceSelector(controller, preferredLabel) {
    const arrived = [];
    let activeSelected = false;
    let graceTimer = null;
    let waitTimer = null;
    let streamEnded = false;
    let committed = null;
    let committedAutomatically = false;

    function clearTimers() {
      window.clearTimeout(graceTimer);
      window.clearTimeout(waitTimer);
    }

    function apply(source, fromPreference) {
      committed = source;
      committedAutomatically = !fromPreference;
      if (source) {
        setActiveSource(source);
        setAutoSelectedFromPreference(fromPreference);
      }
    }

    function commit() {
      if (activeSelected || manualSourceRef.current || controller.signal.aborted || !arrived.length) return;
      // A preference that has not arrived yet is not absent — the probes run in
      // parallel and finish in any order. Committing here would pick around a
      // source that is seconds away, which is exactly how a hand-picked source
      // survived the episode it was chosen on and lost the next one. Wait,
      // unless the stream has ended (so nothing more is coming) or the ceiling
      // has passed (so the list plainly does not carry that label).
      if (preferredLabel
        && !streamEnded
        && waitTimer !== null
        && !arrived.some((source) => source.sourceLabel === preferredLabel)) {
        return;
      }
      activeSelected = true;
      clearTimers();
      const { source, fromPreference } = pickAutoSource(arrived, preferredLabel);
      apply(source, fromPreference);
    }

    return {
      /** Every source that has arrived, in arrival order. */
      arrived,

      /** Feed a source in as it streams back. */
      add(source) {
        arrived.push(source);
        // An exact preference hit needs no further waiting.
        if (preferredLabel && source.sourceLabel === preferredLabel) {
          commit();
          return;
        }
        if (!graceTimer) graceTimer = window.setTimeout(commit, SOURCE_PICK_GRACE_MS);
        // Runs once, and only when a preference could still be coming: past
        // this the pick goes ahead without it rather than leaving the page
        // waiting on a source that may not exist in this list at all.
        if (preferredLabel && waitTimer === null) {
          waitTimer = window.setTimeout(() => {
            waitTimer = null;
            commit();
          }, PREFERENCE_WAIT_MS);
        }
      },

      /**
       * The stream is done: everything that exists has arrived. Commits if the
       * waiting above deferred it, then reconsiders over the full list.
       *
       * The grace window can commit on a handful of sources, so the consensus
       * it used may not be the real one. Recompute and correct — but only while
       * the pick is still automatic (a manual choice is never overridden) and
       * playback has barely begun.
       */
      finish() {
        streamEnded = true;
        clearTimers();
        commit();
        if (controller.signal.aborted || manualSourceRef.current || !committedAutomatically || !committed) return;
        const { source, fromPreference } = pickAutoSource(arrived, preferredLabel);
        if (!source || source === committed) return;
        if ((videoRef.current?.currentTime ?? 0) > 10) return;
        const previous = committed;
        setAutoSelectedFromPreference(fromPreference);
        // Functional update so a manual pick made in the meantime always wins.
        setActiveSource((current) => (current === previous ? source : current));
      },

      cancel: clearTimers,
    };
  }

  async function loadSourcesFromRawStreams(streams, provider, title, mediaType) {
    sourcesAbortRef.current?.abort();
    const controller = new AbortController();
    sourcesAbortRef.current = controller;
    manualSourceRef.current = false;
    setError("");
    retryRef.current = null;
    errorPositionRef.current = 0;
    exhaustedSourcesRef.current = new Set();

    setSourcesLoading(true);
    setSources([]);
    setActiveSource(null);
    setPlaybackMode("");
    setAutoSelectedFromPreference(false);

    const preferredLabel = await fetchPreferredSourceLabel(provider, mediaType, title);
    if (controller.signal.aborted) return;
    const selector = createSourceSelector(controller, preferredLabel);

    try {
      await apiNdjsonStream(
        "/api/check-sources",
        { method: "POST", body: JSON.stringify({ streams, provider, preferredLabel }), signal: controller.signal },
        (source) => {
          if (controller.signal.aborted) return;
          const normalized = normalizeSourceItem(source);
          setSources((prev) => insertSourceSorted(prev, normalized));
          selector.add(normalized);
        },
      );
      selector.finish();
    } catch (sourceError) {
      if (controller.signal.aborted || sourceError.name === "AbortError") return;
      setError(sourceError.message);
      if (isOfflineError(sourceError)) {
        retryRef.current = () => loadSourcesFromRawStreams(streams, provider, title, mediaType);
      }
    } finally {
      selector.cancel();
      if (!controller.signal.aborted) setSourcesLoading(false);
    }
  }

  async function loadEpisodeSources(provider, sourceUrl, episode, title, mediaType) {
    renewSourcesRef.current = () => loadEpisodeSources(provider, sourceUrl, episode, title, mediaType);
    sourcesAbortRef.current?.abort();
    const controller = new AbortController();
    sourcesAbortRef.current = controller;
    manualSourceRef.current = false;
    setError("");
    retryRef.current = null;
    errorPositionRef.current = 0;
    exhaustedSourcesRef.current = new Set();

    setNextEpPrompt(null);
    promptDismissedRef.current = false;
    setSourcesLoading(true);
    setSources([]);
    setActiveSource(null);
    setPlaybackMode("");
    setResumeProgress(null);
    setSelectedEpisode(episode);
    setAutoSelectedFromPreference(false);

    const preferredLabel = await fetchPreferredSourceLabel(provider, mediaType, title);
    if (controller.signal.aborted) return;
    const selector = createSourceSelector(controller, preferredLabel);

    try {
      await apiNdjsonStream(
        `/api/sources?${toQuery({ provider, sourceUrl, episode, preferredLabel })}`,
        { signal: controller.signal },
        (source) => {
          if (controller.signal.aborted) return;
          const normalized = normalizeSourceItem(source);
          setSources((prev) => insertSourceSorted(prev, normalized));
          selector.add(normalized);
        },
      );
      selector.finish();
    } catch (sourceError) {
      if (controller.signal.aborted || sourceError.name === "AbortError") return;
      setError(sourceError.message);
      if (isOfflineError(sourceError)) {
        retryRef.current = () => loadEpisodeSources(provider, sourceUrl, episode, title, mediaType);
      }
    } finally {
      selector.cancel();
      if (!controller.signal.aborted) setSourcesLoading(false);
    }
  }

  async function handleSelectItem(item, targetSeasonUrl = null, targetEpisode = null, exact = false, fromUser = true) {
    const navigation = beginNavigation();
    // A person opening a title is asking to play it — wherever playback goes.
    // A restore is not a person.
    setCastSendState(fromUser ? "armed" : "idle");
    setSelectedItem(item);
    setItemDetail(null);
    setEpisodes([]);
    setSelectedSeason(null);
    setSelectedEpisode("");
    setSources([]);
    setActiveSource(null);
    setPlaybackMode("");
    setAutoSelectedFromPreference(false);
    setItemProgressMap({});
    setDetailLoading(true);
    window.scrollTo({ top: 0, behavior: "smooth" });

    try {
      const detail = await apiJson(`/api/item?${toQuery(item)}`);
      if (navigation !== navigationRef.current) return;
      setItemDetail(detail);
      if (detail.mediaType === "movie") {
        setDetailLoading(false);
        // A movie's streams arrive inside the item, so renewing them means
        // asking for the item again; re-checking these would hand back the
        // same expired tokens.
        renewSourcesRef.current = async () => {
          const fresh = await apiJson(`/api/item?${toQuery(item)}`);
          if (navigation !== navigationRef.current) return;
          await loadSourcesFromRawStreams(fresh.streams || [], fresh.provider, fresh.title, fresh.mediaType);
        };
        await loadSourcesFromRawStreams(detail.streams || [], detail.provider, detail.title, detail.mediaType);
        return;
      }

      // TV: load progress map first so we can determine resume episode
      const progressMap = await fetchItemProgress(item.provider, item.url);
      if (navigation !== navigationRef.current) return;
      setDetailLoading(false);
      setItemProgressMap(progressMap);

      if (hasSeasonList(detail)) {
        // Determine which season to land on. Only a pointer at one viewing —
        // a row of history — overrides what has been watched; anything else
        // offers its season as a fallback and progress decides.
        let season = exact && targetSeasonUrl
          ? (detail.seasons.find((s) => s.url === targetSeasonUrl) || detail.seasons[0])
          : getResumeSeason(detail.seasons, progressMap, targetSeasonUrl);
        setSelectedSeason(season);
        setSourcesLoading(true);

        const episodesData = await apiJson(
          `/api/episodes?${toQuery({ provider: detail.provider, sourceUrl: season.url })}`,
        );
        if (navigation !== navigationRef.current) return;
        const nextEpisodes = episodesData.episodes || [];
        setEpisodes(nextEpisodes);

        // Determine which episode to start on. The episode that came in is
        // honoured when it points at one viewing, and otherwise only while it
        // cannot contradict anything: on the season it was recorded against,
        // and only if that season has never been watched. A favourite made at
        // episode one must not undo six episodes of progress.
        const seasonWatched = Object.values(progressMap)
          .some((entry) => (entry.seasonUrl || "") === (season.url || ""));
        const usePassedEpisode = exact || (!seasonWatched && season.url === targetSeasonUrl);

        let episode;
        const targetEpProg = targetEpisode
          ? progressMap[progressKey(season.url, targetEpisode)]
          : null;
        if (usePassedEpisode && targetEpisode && nextEpisodes.includes(targetEpisode) && (exact || !targetEpProg?.isCompleted)) {
          episode = targetEpisode;
        } else {
          const resumeEp = getResumeEpisode(nextEpisodes, season.url, progressMap);
          if (resumeEp !== null) {
            episode = resumeEp;
          } else {
            // Season complete — advance to next season (Q1a)
            const seasonIdx = detail.seasons.findIndex((s) => s.url === season.url);
            const nextSeason = detail.seasons[seasonIdx + 1];
            if (nextSeason) {
              setSelectedSeason(nextSeason);
              const nextSeasonData = await apiJson(
                `/api/episodes?${toQuery({ provider: detail.provider, sourceUrl: nextSeason.url })}`,
              );
              if (navigation !== navigationRef.current) return;
              const nextSeasonEps = nextSeasonData.episodes || [];
              setEpisodes(nextSeasonEps);
              setSourcesLoading(false);
              if (nextSeasonEps[0]) {
                await loadEpisodeSources(detail.provider, nextSeason.url, nextSeasonEps[0], detail.title, detail.mediaType);
              }
              return;
            }
            // No next season — all done, reset to S1 E1 (Q2a)
            if (season.url !== detail.seasons[0].url) {
              season = detail.seasons[0];
              setSelectedSeason(season);
              const s1Data = await apiJson(
                `/api/episodes?${toQuery({ provider: detail.provider, sourceUrl: detail.seasons[0].url })}`,
              );
              if (navigation !== navigationRef.current) return;
              const s1Eps = s1Data.episodes || [];
              setEpisodes(s1Eps);
              episode = s1Eps[0];
            } else {
              episode = nextEpisodes[0];
            }
          }
        }

        setSourcesLoading(false);
        if (episode) {
          await loadEpisodeSources(detail.provider, season.url, episode, detail.title, detail.mediaType);
        }
        return;
      }

      // 777tv / dramasq: single-season
      const nextEpisodes = detail.episodes || [];
      setEpisodes(nextEpisodes);

      // Same rule as above: no season to get wrong here, but a favourite made
      // at episode one must still not undo progress.
      const seriesWatched = Object.values(progressMap)
        .some((entry) => (entry.seasonUrl || "") === (detail.seasonUrl || ""));

      let episode;
      const targetEpProg2 = targetEpisode
        ? progressMap[progressKey(detail.seasonUrl || null, targetEpisode)]
        : null;
      if ((exact || !seriesWatched) && targetEpisode && nextEpisodes.includes(targetEpisode) && (exact || !targetEpProg2?.isCompleted)) {
        episode = targetEpisode;
      } else {
        const resumeEp = getResumeEpisode(nextEpisodes, detail.seasonUrl || null, progressMap);
        episode = resumeEp !== null ? resumeEp : nextEpisodes[0];
      }

      if (episode) {
        const sourceUrl = detail.detailUrl ?? detail.seasonUrl;
        await loadEpisodeSources(detail.provider, sourceUrl, episode, detail.title, detail.mediaType);
      }
    } catch (detailError) {
      if (navigation !== navigationRef.current) return;
      setSourcesLoading(false);
      setError(detailError.message);
      setDetailLoading(false);
      // A provider that answered "nothing here" is a dead end, and retrying it
      // can never succeed. It is reached from a library row — the title played
      // once, and the provider has since dropped it — so the way out is the
      // title itself: search it and see who else still carries it.
      if (detailError.status === 404) {
        setGoneItem({ title: item.title, provider: item.provider });
      }
      if (isOfflineError(detailError)) {
        retryRef.current = () => handleSelectItem(item, targetSeasonUrl, targetEpisode, exact, fromUser);
      }
    }
  }

  /**
   * Leave a dead end by searching the title across every provider the account
   * can reach. Clears the gone state first so the banner does not outlive the
   * screen it belongs to.
   */
  function handleSearchGoneTitle() {
    const gone = goneItem;
    if (!gone) return;
    leaveItem();
    setQuery(gone.title);
    setProviderFilter("all");
    const providerNames = availableProviders.map((provider) => provider.key);
    if (providerNames.length === 0) {
      setError(isOnline() ? "No providers are enabled for this account." : t.offlineFetch);
      return;
    }
    runProviderSearch(gone.title, providerNames, { fresh: true });
  }

  async function handleSelectSeason(season) {
    if (!itemDetail) return;
    const navigation = beginNavigation();
    setCastSendState("armed");
    setSelectedSeason(season);
    setEpisodes([]);
    setSelectedEpisode("");
    setSources([]);
    setActiveSource(null);
    setSourcesLoading(true);
    try {
      const data = await apiJson(`/api/episodes?${toQuery({ provider: itemDetail.provider, sourceUrl: season.url })}`);
      if (navigation !== navigationRef.current) return;
      const nextEpisodes = data.episodes || [];
      setEpisodes(nextEpisodes);
      // Q4b: resume within this season only; null (all done) falls back to first ep
      const resumeEp = getResumeEpisode(nextEpisodes, season.url, itemProgressMap);
      const episode = resumeEp !== null ? resumeEp : nextEpisodes[0];
      if (episode) {
        await loadEpisodeSources(itemDetail.provider, season.url, episode, itemDetail.title, itemDetail.mediaType);
      } else {
        setSourcesLoading(false);
      }
    } catch (seasonError) {
      if (navigation !== navigationRef.current) return;
      setError(seasonError.message);
      if (isOfflineError(seasonError)) {
        retryRef.current = () => handleSelectSeason(season);
      }
      setSourcesLoading(false);
    }
  }

  function handleSelectSource(source) {
    manualSourceRef.current = true;
    setAutoSelectedFromPreference(false);
    setCastSendState("armed");
    // An explicit choice hands the list back: a source the automatic walk had
    // written off for this episode can be asked for by name, and must then be
    // tried rather than skipped.
    exhaustedSourcesRef.current = new Set();
    void saveSourcePreference(source);
    // Where playback goes — here or on the television — is decided by the
    // player effect, which sees automatic picks as well as this one.
    setActiveSource(source);
  }

  async function handleToggleCurrentEpisodeStatus() {
    if (!currentPlaybackPayload) return;
    const request = sourcesAbortRef.current;
    const key = progressKey(
      currentPlaybackPayload.seasonUrl || null,
      currentPlaybackPayload.episodeLabel || null,
    );
    const isCompleted = !!resumeProgress?.isCompleted;

    if (isCompleted) {
      try {
        await apiJson("/api/me/progress", {
          method: "DELETE",
          body: JSON.stringify({
            providerKey: currentPlaybackPayload.providerKey,
            itemUrl: currentPlaybackPayload.itemUrl,
            seasonUrl: currentPlaybackPayload.seasonUrl || "",
            episodeLabel: currentPlaybackPayload.episodeLabel || "",
          }),
        });
        if (request?.signal.aborted) return;
        setResumeProgress(null);
        setItemProgressMap((prev) => {
          const next = { ...prev };
          delete next[key];
          return next;
        });

        // Offer to clear following episodes too (TV only)
        if (itemDetail?.mediaType === "tv" && episodes.length > 0) {
          const currentIdx = episodes.indexOf(currentPlaybackPayload.episodeLabel);
          if (currentIdx >= 0 && currentIdx < episodes.length - 1) {
            const seasonUrl = currentPlaybackPayload.seasonUrl || null;
            const withProgress = episodes.slice(currentIdx + 1).filter((ep) => {
              return !!itemProgressMap[progressKey(seasonUrl, ep)];
            });
            if (withProgress.length > 0) {
              setMarkBulkDialog({ episodes: withProgress, seasonUrl, action: "unwatched" });
            }
          }
        }
      } catch {}
    } else {
      const video = videoRef.current;
      const duration =
        video?.duration && !Number.isNaN(video.duration) && video.duration > 0
          ? Math.floor(video.duration)
          : 7200;
      try {
        const data = await apiJson("/api/me/progress", {
          method: "PUT",
          body: JSON.stringify({
            ...currentPlaybackPayload,
            durationSeconds: duration,
            positionSeconds: duration,
            event: "pause",
          }),
        });
        if (request?.signal.aborted) return;
        const entry = data?.progress || {
          seasonUrl: currentPlaybackPayload.seasonUrl || "",
          episodeLabel: currentPlaybackPayload.episodeLabel || "",
          durationSeconds: duration,
          positionSeconds: duration,
          progressPercent: 100,
          isCompleted: true,
          lastWatchedAt: new Date().toISOString(),
        };
        setResumeProgress(entry);
        setItemProgressMap((prev) => ({ ...prev, [key]: entry }));

        // Offer to mark previous episodes too (TV only)
        if (itemDetail?.mediaType === "tv" && episodes.length > 0) {
          const currentIdx = episodes.indexOf(currentPlaybackPayload.episodeLabel);
          if (currentIdx > 0) {
            const seasonUrl = currentPlaybackPayload.seasonUrl || null;
            const unmarked = episodes.slice(0, currentIdx).filter((ep) => {
              return !itemProgressMap[progressKey(seasonUrl, ep)]?.isCompleted;
            });
            if (unmarked.length > 0) {
              setMarkBulkDialog({ episodes: unmarked, seasonUrl, action: "watched" });
            }
          }
        }
      } catch {}
    }
  }

  /**
   * Mark one episode finished. Failures are swallowed per episode on purpose:
   * this runs over a batch, and one row the server refused must not abandon
   * the rest.
   */
  async function markEpisodeWatched(ep, seasonUrl, duration) {
    try {
      const data = await apiJson("/api/me/progress", {
        method: "PUT",
        body: JSON.stringify({
          ...currentPlaybackPayload,
          episodeLabel: ep,
          seasonUrl,
          durationSeconds: duration,
          positionSeconds: duration,
          event: "pause",
        }),
      });
      const entry = data?.progress || {
        seasonUrl: seasonUrl || "",
        episodeLabel: ep,
        durationSeconds: duration,
        positionSeconds: duration,
        progressPercent: 100,
        isCompleted: true,
        lastWatchedAt: new Date().toISOString(),
      };
      setItemProgressMap((prev) => ({ ...prev, [progressKey(seasonUrl, ep)]: entry }));
    } catch {}
  }

  /** Forget one episode's progress. Same per-episode tolerance as above. */
  async function clearEpisodeProgress(ep, seasonUrl) {
    try {
      await apiJson("/api/me/progress", {
        method: "DELETE",
        body: JSON.stringify({
          providerKey: currentPlaybackPayload.providerKey,
          itemUrl: currentPlaybackPayload.itemUrl,
          seasonUrl: seasonUrl || "",
          episodeLabel: ep,
        }),
      });
      setItemProgressMap((prev) => {
        const next = { ...prev };
        delete next[progressKey(seasonUrl, ep)];
        return next;
      });
    } catch {}
  }

  async function handleMarkBulk() {
    if (!markBulkDialog || !currentPlaybackPayload) return;
    const { episodes: bulkEps, seasonUrl, action } = markBulkDialog;
    setMarkBulkDialog(null);

    if (action === "watched") {
      const video = videoRef.current;
      const duration =
        video?.duration && !Number.isNaN(video.duration) && video.duration > 0
          ? Math.floor(video.duration)
          : 7200;
      await Promise.all(bulkEps.map((ep) => markEpisodeWatched(ep, seasonUrl, duration)));
    } else {
      await Promise.all(bulkEps.map((ep) => clearEpisodeProgress(ep, seasonUrl)));
    }
  }

  async function handleToggleFavorite() {
    if (!currentPlaybackPayload) return;
    if (isCurrentFavorite) {
      const target = favoriteEntries.find((entry) => (
        entry.providerKey === currentPlaybackPayload.providerKey
        && entry.itemUrl === currentPlaybackPayload.itemUrl
        && (entry.seasonUrl || null) === (currentPlaybackPayload.seasonUrl || null)
        && (entry.episodeLabel || null) === (currentPlaybackPayload.episodeLabel || null)
      ));
      if (!target) return;
      await apiJson(`/api/me/favorites/${target.id}`, { method: "DELETE" });
      setFavoriteEntries((current) => current.filter((entry) => entry.id !== target.id));
      return;
    }

    const data = await apiJson("/api/me/favorites", {
      method: "POST",
      body: JSON.stringify(currentPlaybackPayload),
    });
    setFavoriteEntries((current) => [data.favorite, ...current.filter((entry) => entry.id !== data.favorite.id)]);
  }

  // The portal owns the only top bar; Browse projects its controls into it.
  usePortalChrome(() => (
    <div className="usr-chrome">
      <form className="usr-searchform" onSubmit={handleSearch}>
        <div className="usr-searchbox">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
            <circle cx="11" cy="11" r="6.5" />
            <path d="m20 20-3.6-3.6" />
          </svg>
          <ImeSafeInput
            name="q"
            type="search"
            value={query}
            onValueChange={setQuery}
            // The Enter that confirms an IME candidate is not a request to
            // search: the field holds half romanization, half candidate at
            // that moment, and Safari happily submits the form on it. 229 is
            // the legacy keyCode every composing keystroke reports.
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.nativeEvent.isComposing || e.keyCode === 229)) {
                e.preventDefault();
              }
            }}
            placeholder={t.searchPlaceholder}
            aria-label={t.searchPlaceholder}
          />
          {query ? (
            <button
              type="button"
              className="usr-input-clear"
              onClick={(e) => {
                setQuery("");
                e.currentTarget.closest(".usr-searchbox")?.querySelector("input")?.focus();
              }}
              aria-label={t.clearInput}
            >
              ×
            </button>
          ) : null}
        </div>
        <button type="submit" className="usr-btn usr-btn-primary" disabled={searching}>
          {searching ? t.loadingResults : t.searchButton}
        </button>
      </form>

      <div className="usr-topbar-spacer" />

      <CastButton t={t} />

      {!selectedItem && providerFilterOptions.length > 1 && (
        <div className="usr-seg" role="group" aria-label={t.providerFilter}>
          {providerFilterOptions.map((option) => (
            <button
              type="button"
              key={option}
              className={providerFilter === option ? "is-active" : ""}
              onClick={() => handleProviderFilter(option)}
            >
              {/* The key is the site's own name and is not translated, so it
                  is shown as-is. This used to be a ternary chain of per
                  provider strings that had to be extended for every provider
                  added, and silently fell through to the last one otherwise. */}
              {option === "all" ? t.providerAll : option}
            </button>
          ))}
        </div>
      )}

      <div className="usr-lang" role="group" aria-label="Language">
        <button type="button" className={language === "zh-TW" ? "is-active" : ""} onClick={() => setLanguage("zh-TW")}>繁中</button>
        <button type="button" className={language === "en" ? "is-active" : ""} onClick={() => setLanguage("en")}>EN</button>
      </div>
    </div>
  ), [query, searching, selectedItem, providerFilter, providerFilterOptions, language, t]);

  return (
    <div className="app-shell">

      {/* ── Main ─────────────────────────────────────────────── */}
      <div className="main-content">

        {/* Hero — only when idle */}
        {!searching && !error && results.length === 0 && !selectedItem && (
          <BrowseHome continueItems={continueItems} favoriteItems={favoriteItems} t={t} onSelect={handleSelectItem} />
        )}

        {/* A title the provider has dropped. Replaces the bare error, which
            said "no episodes yet" and offered nothing to do about it: these are
            reached from a library row, so the title played once and "yet" reads
            as a bug in this app. The way out is the title itself. */}
        {goneItem ? (
          <div className="error-banner is-gone">
            <div className="gone-text">
              <strong>{fmt(t.itemGone, { p: goneItem.provider })}</strong>
              <span>{t.itemGoneHint}</span>
            </div>
            <button type="button" className="gone-action" onClick={handleSearchGoneTitle}>
              {t.searchOtherProviders}
            </button>
          </div>
        ) : null}
        {!goneItem && error ? <div className="error-banner">{error}</div> : null}

        {/* ── Detail view ────────────────────────────────────── */}
        {selectedItem && (
          <section className="detail-view">
            {/* Body: poster+pickers on left, player on right */}
            {/* Player leads; season/episode rail is secondary. */}
            <div className={`watch-layout${showRail ? "" : " no-rail"}`}>
              <div className="watch-main">
                <div ref={playerCardRef} className={`player-card${immersive ? " is-immersive" : ""}`}>
                  {controlledBy && !immersive ? (
                    // The driven screen shows who is driving it. Fixed over
                    // everything, pulsing so it reads as live. It lives inside
                    // the player card — not the topbar chrome, whose snapshot
                    // would freeze it, and not the page root, which browser
                    // fullscreen of this card would stop rendering. Not shown
                    // while immersive: whoever is watching the handed-over
                    // full screen asked for a picture, not a status bar.
                    <div className="vp-driven" role="status">
                      <span className="vp-driven-dot" />
                      {(t.controlledFrom || "Controlled from {d}").replace("{d}", controlledBy)}
                      {/* The person at this screen outranks the account: one
                          press and this browser leaves every picker and goes
                          deaf to commands, until Profile turns it back on. */}
                      <button type="button" className="vp-driven-detach" onClick={handleDetach}>
                        {t.castDetach || "Stop remote control"}
                      </button>
                    </div>
                  ) : null}
                  {fsHint || detachedNote ? (
                    <div className="vp-fs-hint" role="status">
                      {detachedNote
                        ? (t.castDetached || "Remote control is off for this browser — turn it back on from Profile.")
                        : (t.castFsHint || "Tap the picture — or press OK — for browser fullscreen")}
                    </div>
                  ) : null}
                  {cast.target || cast.lostDevice ? (
                    // Connected to another device, this page *is* the remote:
                    // the player area shows what the receiver is doing and
                    // the controls that drive it, not a dark video element.
                    // The episode and source rows below keep working — while
                    // this panel is up, choosing one plays it over there.
                    <RemotePanel
                      t={t}
                      // Proxied like every other poster: providers refuse
                      // hot-linked images, so the raw URL draws nothing.
                      poster={posterProxyUrl(
                        cast.target?.state?.posterUrl
                          || cast.lostDevice?.state?.posterUrl
                          || selectedItem.posterUrl
                          || itemDetail?.posterUrl
                          || "",
                      )}
                      canSend={Boolean(cast.target) && Boolean(activeSource) && castSendState === "idle" && !receiverShowsThis}
                      onSendCurrent={() => setCastSendState("armed")}
                    />
                  ) : (
                  <VideoPlayer
                    videoRef={videoRef}
                    hls={hlsInstance}
                    adCuts={adCuts}
                    onCreatePreview={createPreview}
                    onDownload={handleDownload}
                    download={download}
                    externalSubtitles={externalSubtitles}
                    onRequestSubtitle={requestSubtitle}
                    t={t}
                    title={itemDetail?.title || selectedItem.title}
                    subtitle={[activeSource?.sourceLabel, selectedEpisode].filter(Boolean).join(" · ")}
                    onPrev={itemDetail?.mediaType === "tv" ? () => goToNeighbour(episodeNeighbours.prev) : null}
                    onNext={itemDetail?.mediaType === "tv" ? () => goToNeighbour(episodeNeighbours.next) : null}
                    prevLabel={episodeNeighbours.prev?.label}
                    nextLabel={episodeNeighbours.next?.label}
                    blocked={!activeSource ? (
                      <>
                        {(detailLoading || sourcesLoading) && <div className="spinner" />}
                        <p>{detailLoading ? t.loadingDetails : sourcesLoading ? t.loadingSources : t.noSources}</p>
                      </>
                    ) : null}
                    overlay={nextEpPrompt ? (
                      <div className="autoplay-prompt">
                        <div className="prompt-header">
                          <span className="prompt-title">{t.upNext}: {nextEpPrompt.episode || nextEpPrompt.season?.label}</span>
                          <button type="button" className="prompt-close" onClick={() => { setNextEpPrompt(null); promptDismissedRef.current = true; }}>×</button>
                        </div>
                        <div className="prompt-progress">
                          <div className="prompt-progress-bar" style={{ width: `${(nextEpPrompt.countdown / 120) * 100}%` }} />
                        </div>
                        <div className="prompt-actions">
                          <button type="button" className="btn-play-now" onClick={() => handleTriggerNextEpisode(nextEpPrompt)}>
                            {t.playNow} ({nextEpPrompt.countdown}s)
                          </button>
                          <button type="button" className="btn-cancel-autoplay" onClick={() => { setNextEpPrompt(null); promptDismissedRef.current = true; }}>
                            {t.cancelAutoPlay}
                          </button>
                        </div>
                      </div>
                    ) : null}
                  />
                  )}
                  {immersive ? (
                    // The way out of the handed-over full screen, for whoever
                    // is at *this* device. Esc does the same.
                    <button
                      type="button"
                      className="vp-immersive-exit"
                      onClick={() => setImmersive(false)}
                      aria-label={t.exitFullscreen}
                    >
                      ×
                    </button>
                  ) : null}
                  {playerError && !cast.target && !cast.lostDevice ? <div className="error-box">{playerError}</div> : null}
                  {playerNotice && !playerError && !cast.target && !cast.lostDevice
                    ? <div className="notice-box" role="status">{playerNotice}</div>
                    : null}
                </div>

                <div className="watch-info">
                  <div className="watch-title-row">
                    <PosterImage
                      src={selectedItem.posterUrl || itemDetail?.posterUrl}
                      alt={selectedItem.title}
                      className="watch-poster"
                      fallbackClassName="watch-poster-fallback"
                    />
                    <div className="watch-title-text">
                      <h2>{itemDetail?.title || selectedItem.title}</h2>
                      <div className="watch-chips">
                        <span className="chip chip-accent">{selectedItem.provider}</span>
                        <span className="chip">{normalizeMediaTypeLabel(itemDetail?.mediaType || selectedItem.mediaType, t)}</span>
                        {selectedEpisode ? <span className="chip">{selectedEpisode}</span> : null}
                        {activeSource ? (
                          <span className="watch-mode">
                            {t.playbackMode}: {playbackMode === "proxy" ? t.playbackProxy : t.playbackDirect}
                            {playbackEngine ? ` · ${playbackEngine}` : ""}
                          </span>
                        ) : null}
                      </div>
                      {detailLoading && <p className="detail-hint">{t.loadingDetails}</p>}
                      {!detailLoading && !resumeProgress?.isCompleted && resumeProgress?.positionSeconds > 30 && (
                        <p className="detail-hint">
                          {t.resumeFrom} {Math.floor(Math.max(0, resumeProgress.positionSeconds - 30) / 60)}m {Math.max(0, resumeProgress.positionSeconds - 30) % 60}s
                        </p>
                      )}
                    </div>
                    <div className={`watch-title-actions${activeSource ? "" : " compact"}`}>
                      {activeSource ? (
                        <button
                          type="button"
                          className={`btn-mark-watched ${currentEpIsCompleted ? "is-completed" : ""}`}
                          onClick={handleToggleCurrentEpisodeStatus}
                        >
                          {currentEpIsCompleted ? t.markUnwatched : t.markWatched}
                        </button>
                      ) : null}
                      {!detailLoading && (
                        <button
                          type="button"
                          className={`favorite-toggle ${isCurrentFavorite ? "active" : ""}`}
                          onClick={handleToggleFavorite}
                          aria-label={isCurrentFavorite ? "Remove from favorites" : "Add to favorites"}
                          title={isCurrentFavorite ? "Remove from favorites" : "Add to favorites"}
                        >
                          <svg viewBox="0 0 24 24" aria-hidden="true">
                            <path d="M12 21 3.8 12.8A5.6 5.6 0 0 1 11.7 4.9L12 5.2l.3-.3a5.6 5.6 0 1 1 7.9 7.9z" />
                          </svg>
                        </button>
                      )}
                    </div>
                  </div>

                  <SourceSelect
                    label={t.availableSources}
                    rows={sourceRows}
                    activeKey={sourceKey(activeSource)}
                    onSelect={handleSelectSource}
                    loading={detailLoading || sourcesLoading}
                    loadingText={detailLoading ? t.loadingDetails : t.loadingSources}
                    emptyText={t.noSources}
                    note={autoSelectedFromPreference && !sourcesLoading ? t.preferenceAutoSelected : ""}
                    adNote={activeSource?.adSeconds > 0
                      ? t.metaAdsExcluded.replace("{s}", activeSource.adSeconds)
                    : ""}
                    adTag={t.srcAdsStripped}
                    adTagTitle={t.srcAdsStrippedTitle}
                  />
                </div>
              </div>

              {showRail ? (
                <aside className="watch-rail">
                  <SeasonSelect
                    label={t.seasons}
                    options={seasonOptions}
                    value={selectedSeason?.url}
                    onChange={(url) => {
                      const season = (itemDetail?.seasons || []).find((entry) => entry.url === url);
                      if (season) handleSelectSeason(season);
                    }}
                  />
                  <EpisodeRail
                    heading={t.episodes}
                    rows={episodeRows}
                    onSelect={handleSelectEpisodeLabel}
                    watchedLabel={t.watched}
                    nowPlayingLabel={t.nowPlaying}
                  />
                </aside>
              ) : null}
            </div>
          </section>
        )}

        {/* ── Results grid ───────────────────────────────────── */}
        {/* A completed search can be empty across all or just the selected provider. */}
        {!searching && !selectedItem && visibleSearchGroups.length === 0 && !error && results.length > 0 ? (
          <p className="empty-search" role="status">{t.noResults}</p>
        ) : null}

        {visibleSearchGroups.length > 0 && (
          <section className="results-section">
            <h2 className="results-title">{t.searchResults} <span>{lastSearchQueryRef.current}</span></h2>
            {visibleSearchGroups.map((group) => (
              <div className="results-group" key={group.provider}>
                <div className="group-heading">
                  {group.provider}
                  {!pendingSearchProviders.includes(group.provider) && (
                    <span className="badge">{group.items.length}</span>
                  )}
                </div>
                {pendingSearchProviders.includes(group.provider) ? (
                  <div className="poster-grid">
                    {Array.from({ length: 10 }).map((_, i) => (
                      <div
                        key={i}
                        className="skeleton-card"
                        style={{ animationDelay: `${i * 0.06}s` }}
                      />
                    ))}
                  </div>
                ) : (
                  <div className="poster-grid">
                    {group.items.map((item) => (
                      <button
                        type="button"
                        key={`${item.provider}:${item.url}`}
                        className={`result-card ${selectedItem?.url === item.url ? "active" : ""}`}
                        onClick={() => handleSelectItem(item)}
                      >
                        <span className="result-card-art">
                          <PosterImage
                            src={item.posterUrl}
                            alt={item.title}
                            className="poster-img"
                            fallbackClassName="poster-fallback"
                          />
                        </span>
                        <span className="result-card-text">
                          <span className="result-card-title">{item.title}</span>
                          <span className="result-card-meta">{normalizeMediaTypeLabel(item.mediaType, t)}</span>
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </section>
        )}

      </div>

      {markBulkDialog && (
        <div className="confirm-overlay" onClick={() => setMarkBulkDialog(null)}>
          <div className="confirm-card" onClick={(e) => e.stopPropagation()}>
            <p className="confirm-message">
              {markBulkDialog.action === "watched" ? t.markPrevConfirm : t.markNextConfirm}
            </p>
            <div className="confirm-actions">
              <button type="button" className="confirm-no" onClick={() => setMarkBulkDialog(null)}>
                {t.no}
              </button>
              <button type="button" className="confirm-yes" onClick={handleMarkBulk}>
                {t.yes}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default App;
