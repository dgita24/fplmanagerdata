import { supabase } from '../lib/supabase.ts'
  import { applyAutoSubsAndMultipliers, bonusFromBpsRows, computePlayerLtpContribution, computeSpeculativeLtpSubs, computeSpeculativePointsAdjustment, fetchFixtures, fetchLiveGW, getPlayerLiveComputed, getTeamGwStatus, type FixtureInfo, type LiveStatLine, type TeamStatus } from '../lib/fplLive.ts'
  import { getAvailableGameweeks, getGameweekNeighbors, resolveGameweekSelection } from '../lib/fixturesGameweekNavigation.ts';
  import { initGWPointsModal, makePlayerNameClickable } from '../lib/gwPointsModal.js';

  let managerIds: number[] = []
  let favouriteIds: Set<number> = new Set();
  let showFavouritesOnly = false;

  // ==============================
  // SWR + localStorage snapshot (Live Standings)
  // ==============================
  const LIVE_SNAPSHOT_KEY_PREFIX = 'fpl_live_snapshot_v1:'; // per-GW key: `${prefix}${gw}`
  const LIVE_TTL_MS = Number.POSITIVE_INFINITY; // cache until manual refresh
  const LIVE_REFRESH_THROTTLE_MS = 8 * 1000; // avoid hammering refreshes

  type LiveSnapshot = {
    ts: number;
    gw: number;
    compareToId: string;
    liveSortKey: "livePointsBeforeHits" | "transferCost" | "ltp" | "totalPoints" | "diff";
    liveSortDir: "asc" | "desc";
    managerIds: number[];
    data: any[];
    latestGW: number;
  };

  let lastBackgroundRefreshAt = 0;

  function safeJsonParse<T>(value: string | null): T | null {
    if (!value) return null;
    try { return JSON.parse(value) as T; } catch { return null; }
  }

  function liveSnapshotKeyForGw(gw: number) {
    return `${LIVE_SNAPSHOT_KEY_PREFIX}${gw}`;
  }

  function loadLiveSnapshot(gw: number): LiveSnapshot | null {
    return safeJsonParse<LiveSnapshot>(localStorage.getItem(liveSnapshotKeyForGw(gw)));
  }

  function saveLiveSnapshot(snapshot: LiveSnapshot) {
    try {
      localStorage.setItem(liveSnapshotKeyForGw(snapshot.gw), JSON.stringify(snapshot));
    } catch (e) {
      console.warn('Could not save live snapshot', e);
    }
  }

  function isSnapshotUsable(s: LiveSnapshot | null, gw: number, ids: number[]) {
    if (!s) return false;
    if (!Array.isArray(s.data)) return false;
    if (Number(s.gw) !== Number(gw)) return false;

    // Make sure it's the same manager set (order-insensitive)
    const a = [...(s.managerIds || [])].map(Number).sort((x, y) => x - y);
    const b = [...ids].map(Number).sort((x, y) => x - y);
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;

    return true;
  }

  function renderLiveFromState() {
   // Ensure dropdown options exist before we read and render with the value
   populateCompareManager();
   populateManagerFilter();

   // Disable non-favourites in the dropdown when favourites-only is on
   if (showFavouritesOnly) {
     Array.from(managerFilterSelect.options).forEach((opt) => {
       if (!opt.value) return
       const id = Number(opt.value)
       opt.disabled = !Number.isNaN(id) && !favouriteIds.has(id)
     })
     const selected = managerFilterSelect.value
     const selectedId = Number(selected)
     const invalidSelected =
       selected &&
       !Number.isNaN(selectedId) &&
       !favouriteIds.has(selectedId)
     if (invalidSelected) managerFilterSelect.value = ""
   } else {
     Array.from(managerFilterSelect.options).forEach((opt) => (opt.disabled = false))
   }

   const compareId = compareManagerSelect.value;
   const managerFilterId = managerFilterSelect.value;
   let dataToRender = showFavouritesOnly
     ? liveData.filter(m => favouriteIds.has(m.entryId))
     : liveData;

  if (managerFilterId) {
    dataToRender = dataToRender.filter(m => m.entryId.toString() === managerFilterId);
  }

  if (showFavouritesOnly && dataToRender.length === 0) {
    out.innerHTML = "<p class='status status--warning'>No favourites set yet. Tap a manager name → tap ⭐ to add.</p>";
    return;
  }

  out.innerHTML = makeLiveTable(dataToRender, compareId);
  attachManagerButtons();
  attachRankFavButtons();
  attachLiveSortHandlers();
}

const managerDataCache = new Map<string, any>();
  const squadPicksCache = new Map<string, any>();

  async function loadManagerIdsFromSupabase() {
    const { data: { user } } = await supabase.auth.getUser()

    if (!user) {
      window.location.replace('/login')
      return { authenticated: false, managerIds: [], favouriteManagerIds: [] }
    }

    try {
      const [listResult, profileResult] = await Promise.all([
        supabase
          .from('user_manager_lists')
          .select('manager_ids, favourite_manager_ids')
          .eq('user_id', user.id)
          .single(),
        supabase
          .from('user_profiles')
          .select('fpl_entry_id')
          .eq('user_id', user.id)
          .single()
      ]);

      const { data, error } = listResult;
      if (error && error.code !== 'PGRST116') {
        console.error('Error loading manager IDs:', error)
        return { authenticated: true, managerIds: [], favouriteManagerIds: [] }
      }

      const profileData = profileResult.data;
      const rawId = Number(profileData?.fpl_entry_id);
      ownEntryId = Number.isFinite(rawId) && rawId > 0 ? rawId : null;

      return {
        authenticated: true,
        managerIds: data?.manager_ids || [],
        favouriteManagerIds: data?.favourite_manager_ids || []
      }
    } catch (e) {
      console.error('Error:', e)
      return { authenticated: false, managerIds: [], favouriteManagerIds: [] }
    }
  }

  const out = document.getElementById("live-output")!;
  const gwFilterSelect = document.getElementById("gw-filter") as HTMLSelectElement;
  const compareManagerSelect = document.getElementById("compare-manager") as HTMLSelectElement;
  const managerFilterSelect = document.getElementById("manager-filter") as HTMLSelectElement;
  const loadingStatus = document.getElementById("loading-status")!;
  const lastUpdatedEl = document.getElementById("last-updated")!;
  const managerCountEl = document.getElementById("manager-count")!;
  const refreshBtn = document.getElementById("refresh-btn")!;
  const squadModal = document.getElementById("squad-modal")!;
  const squadModalContent = document.getElementById("squad-modal-content")!;
  const closeSquadModal = document.getElementById("close-squad-modal")!;
  const playerModal = document.getElementById("player-modal")!;
  const playerModalContent = document.getElementById("player-modal-content")!;
  const closePlayerModal = document.getElementById("close-player-modal")!;
  const captainsBtn = document.getElementById("captains-btn");
  const captainsModal = document.getElementById("captains-modal");
  const captainsModalContent = document.getElementById("captains-modal-content");
  const closeCaptainsModal = document.getElementById("close-captains-modal");
  const captainsFavToggle = document.getElementById("captains-fav-toggle") as HTMLButtonElement | null;

  const fixturesModal = document.getElementById("fixtures-modal");
  const fixturesModalContent = document.getElementById("fixtures-modal-content");
  const matchDetailModal = document.getElementById("match-detail-modal");
  const matchDetailContent = document.getElementById("match-detail-content");

  let captainsShowFavouritesOnly = false;
  type CaptainSort = "manager" | "desc" | "asc";
  let captainSort: CaptainSort = "manager";
  let viceSort: CaptainSort = "manager";

  function renderCaptainsModal() {
    if (!captainsModalContent) return;
    const data = captainsShowFavouritesOnly
      ? liveData.filter(m => favouriteIds.has(m.entryId))
      : liveData;
    captainsModalContent.innerHTML = makeCaptainVcTable(data);
  }

  function updateCaptainsFavToggle() {
    if (!captainsFavToggle) return;
    if (captainsShowFavouritesOnly) {
      captainsFavToggle.classList.add('badge-toggle--active');
    } else {
      captainsFavToggle.classList.remove('badge-toggle--active');
    }
  }

  async function saveFavouritesToSupabase(ids: number[]) {
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return;

      const { error } = await supabase
        .from('user_manager_lists')
        .update({
          favourite_manager_ids: ids,
          updated_at: new Date().toISOString()
        })
        .eq('user_id', user.id);

      if (error) console.error('Error saving favourites:', error);
    } catch (e) {
      console.error('Error saving favourites:', e);
    }
  }

  function updateManagerCountButton() {
    managerCountEl.textContent = `⭐ Toggle Favourites`;
    if (showFavouritesOnly) {
      managerCountEl.classList.add('badge-toggle--active');
    } else {
      managerCountEl.classList.remove('badge-toggle--active');
    }
  }

  async function toggleFavourite(entryId: number) {
    if (favouriteIds.has(entryId)) {
      favouriteIds.delete(entryId);
    } else {
      favouriteIds.add(entryId);
    }
    updateManagerCountButton();
    renderLiveFromState();
    await saveFavouritesToSupabase([...favouriteIds]);
  }

  interface PlayerInfo {
    name: string;
    position: number;
    team: number;
    availabilityStatus?: string;
    chanceOfPlayingThisRound?: number | null;
  }

  interface TeamInfo {
    name: string;
    shortName: string;
  }

  interface LiveStats extends LiveStatLine {
    bps: number;
    goals_scored: number;
    assists: number;
    clean_sheets: number;
    goals_conceded: number;
    own_goals: number;
    penalties_saved: number;
    penalties_missed: number;
    yellow_cards: number;
    red_cards: number;
    saves: number;
    clearances_blocks_interceptions: number;
    recoveries: number;
    tackles: number;
    defensive_contribution: number;
  }

  type BpsEntry = {
    name: string;
    value: number;
  };

  const BPS_LIMIT = 6;
  // Max concurrent element-summary requests when computing per-fixture DEFCON
  const DEFCON_SUMMARY_CONCURRENCY = 3;

  let liveData: any[] = [];
  let latestGW: number = 1;
  let ownEntryId: number | null = null;
  let playerCache = new Map<number, PlayerInfo>();
  let teamCache = new Map<number, TeamInfo>();
  let livePointsCache = new Map<number, LiveStats>();
  let projectedBonusCache = new Map<string, number>();
  let teamStatusCache = new Map<string, TeamStatus>();
  let fixturesCache: FixtureInfo[] = [];
  // Cache: "teamId:prevFixtureIds" → Map<playerId, per-fixture rawDefconValue>
  // Cleared whenever the main caches are refreshed to avoid stale data.
  let perFixtureDefconCache = new Map<string, Map<number, number>>();

  // Keep track of which GW the in-memory live caches refer to
  let liveCachesGw: number | null = null;
  let liveCachesLoadedAt = 0;
  const LIVE_CACHES_TTL_MS = 60_000; // 60s – adjust or remove TTL if you prefer

  async function ensureLiveCaches(gw: number, opts?: { force?: boolean }) {
    const now = Date.now();
    const stale = now - liveCachesLoadedAt > LIVE_CACHES_TTL_MS;
    const wrongGw = liveCachesGw !== gw;
    const force = !!opts?.force;

    // If caches look fine for this GW and are fresh, do nothing
    if (
      !force &&
      !wrongGw &&
      !stale &&
      livePointsCache.size > 0 &&
      fixturesCache.length > 0
    ) {
      return;
    }

    // Reset caches
    fixturesCache = [];
    livePointsCache.clear();
    projectedBonusCache.clear();
    teamStatusCache.clear();
    perFixtureDefconCache.clear();

    // Refill caches for this GW
    await Promise.all([
      fetchFixtures({
        gw,
        fixturesCache,
        projectedBonusCache,
        teamStatusCache,
        includeFinishedProvisional: true,
        cacheBuster: undefined
      }),
      fetchLiveGW({
        gw,
        livePointsCache,
        includeExtendedStats: true,
        cacheBuster: undefined
      })
    ]);

    liveCachesGw = gw;
    liveCachesLoadedAt = now;
  }

  
  // ==============================
  // Live table sorting (client-side)
  // Default: GW desc (tie-break: Total desc)
  // ==============================
  let liveSortKey: "livePointsBeforeHits" | "transferCost" | "ltp" | "totalPoints" | "diff" = "livePointsBeforeHits";
  let liveSortDir: "asc" | "desc" = "desc";

  function normalizeNumber(v: any) {
    if (v === null || v === undefined || v === "") return Number.NEGATIVE_INFINITY;
    const n = Number(v);
    return Number.isFinite(n) ? n : Number.NEGATIVE_INFINITY;
  }

  function forceDefaultLiveSort() {
    liveSortKey = "livePointsBeforeHits";
    liveSortDir = "desc";
  }

  function sortLiveRows(rows: any[]) {
    const copy = [...rows];
    copy.sort((a, b) => {
      const av = normalizeNumber(a?.[liveSortKey]);
      const bv = normalizeNumber(b?.[liveSortKey]);
      const primaryDelta = av - bv; // asc

      // Apply primary sort
      const primaryResult = liveSortDir === "asc" ? primaryDelta : -primaryDelta;
      if (primaryResult !== 0) return primaryResult;

      // Tie-breaker: when sorting by GW or LtP, sort by Total desc
      if (liveSortKey === "livePointsBeforeHits" || liveSortKey === "ltp") {
        const at = normalizeNumber(a?.totalPoints);
        const bt = normalizeNumber(b?.totalPoints);
        const totalDelta = at - bt; // asc
        return -totalDelta; // desc
      }

      return 0;
    });
    return copy;
  }

  function setLiveSort(nextKey: typeof liveSortKey) {
    if (nextKey === liveSortKey) {
      liveSortDir = liveSortDir === "asc" ? "desc" : "asc";
      return;
    }
    liveSortKey = nextKey;
    // default direction by column
    liveSortDir = "desc";
  }

  function attachLiveSortHandlers() {
    document.querySelectorAll(".live-table th[data-sort]").forEach(th => {
      th.addEventListener("click", () => {
        const key = th.getAttribute("data-sort") as typeof liveSortKey | null;
        if (!key) return;

        setLiveSort(key);

        // Re-render through renderLiveFromState so favourites filter is respected
        renderLiveFromState();
      });
    });
  }

  // Load token for cancellation
  let currentLoadToken = 0;
  const DEFAULT_FETCH_CONCURRENCY = 4;

  closeSquadModal.addEventListener("click", () => {
    squadModal.classList.remove("is-open");
  });

  closePlayerModal.addEventListener("click", () => {
    playerModal.classList.remove("is-open");
  });

  closeCaptainsModal?.addEventListener("click", () => {
    captainsModal?.classList.remove("is-open");
  });

  captainsBtn?.addEventListener("click", () => {
    if (!captainsModal || !captainsModalContent) return;
    captainsShowFavouritesOnly = showFavouritesOnly;
    updateCaptainsFavToggle();
    renderCaptainsModal();
    captainsModal.classList.add("is-open");
  });

  captainsFavToggle?.addEventListener("click", () => {
    captainsShowFavouritesOnly = !captainsShowFavouritesOnly;
    updateCaptainsFavToggle();
    renderCaptainsModal();
  });

  captainsModalContent?.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>(
      "button[data-cap-sort]",
    );
    if (!button) return;

    switch (button.dataset.capSort) {
      case "captain-manager":
        captainSort = "manager";
        break;
      case "captain-player":
        captainSort = captainSort === "desc" ? "asc" : "desc";
        break;
      case "vice-manager":
        viceSort = "manager";
        break;
      case "vice-player":
        viceSort = viceSort === "desc" ? "asc" : "desc";
        break;
      default:
        return;
    }

    renderCaptainsModal();
  });

  // ==============================
  // Fixtures Modal
  // ==============================

  interface FixtureRaw {
    id: number;
    team_h: number;
    team_a: number;
    team_h_score: number | null;
    team_a_score: number | null;
    started: boolean;
    finished: boolean;
    finished_provisional: boolean;
    kickoff_time?: string;
    stats?: Array<{
      identifier: string;
      h?: Array<{ element: number; value: number }>;
      a?: Array<{ element: number; value: number }>;
    }>;
  }

  interface LivePlayerEntry {
    id: number;
    stats: Record<string, number>;
    explain: Array<{
      fixture: number;
      stats: Array<{ identifier: string; points: number; value: number }>;
    }>;
  }

  function closeMatchDetailModal() {
    matchDetailModal?.classList.remove("is-open");
  }

  function closeFixturesModal() {
    fixturesModal?.classList.remove("is-open");
    closeMatchDetailModal();
  }

  let fixturesModalRequestId = 0;

  function getFixturesModalAvailableGameweeks(): number[] {
    return getAvailableGameweeks(Array.from(gwFilterSelect.options, (option) => option.value));
  }

  function renderFixturesModalHeader(gw: number, previousGw: number | null, nextGw: number | null): string {
    return `
      <div class="fixtures-gw-nav">
        <div class="fixtures-gw-nav-center">
          <button
            class="btn btn--neutral btn--small fixtures-gw-nav-btn"
            type="button"
            data-nav-gw="prev"
            aria-label="Previous gameweek fixtures"
            ${previousGw === null ? "disabled" : ""}
          >
            ←
          </button>
          <div class="fixtures-gw-title">GW ${gw} Fixtures</div>
          <button
            class="btn btn--neutral btn--small fixtures-gw-nav-btn"
            type="button"
            data-nav-gw="next"
            aria-label="Next gameweek fixtures"
            ${nextGw === null ? "disabled" : ""}
          >
            →
          </button>
        </div>
        <button
          class="btn btn--danger btn--small"
          type="button"
          data-close-fixtures="true"
          aria-label="Close fixtures"
        >
          ✕
        </button>
      </div>
    `;
  }

  function attachFixturesGwNavHandlers(previousGw: number | null, nextGw: number | null, requestId: number) {
    if (requestId !== fixturesModalRequestId) return;

    const prevBtn = fixturesModalContent?.querySelector('[data-nav-gw="prev"]');
    const nextBtn = fixturesModalContent?.querySelector('[data-nav-gw="next"]');
    const closeBtn = fixturesModalContent?.querySelector('[data-close-fixtures]');

    prevBtn?.addEventListener("click", () => {
      if (requestId !== fixturesModalRequestId) return;
      if (previousGw === null) return;
      closeMatchDetailModal();
      openFixturesModal(previousGw);
    });
    nextBtn?.addEventListener("click", () => {
      if (requestId !== fixturesModalRequestId) return;
      if (nextGw === null) return;
      closeMatchDetailModal();
      openFixturesModal(nextGw);
    });
    closeBtn?.addEventListener("click", () => closeFixturesModal());
  }

  async function openMatchDetail(fixture: FixtureRaw, gw: number) {
    if (!matchDetailModal || !matchDetailContent) return;

    matchDetailContent.innerHTML = `<div class="fixtures-loading">Loading match details…</div>`;
    matchDetailModal.classList.add("is-open");

    try {
      const [liveRes, fixturesRes] = await Promise.all([
        fetch(`/api/fpl/event/${gw}/live?v=${Date.now()}`, { cache: "no-store" }),
        fetch(`/api/fpl/fixtures?event=${gw}&v=${Date.now()}`, { cache: "no-store" })
      ]);
      if (!liveRes.ok) throw new Error("Failed to fetch live data");
      const data = await liveRes.json();
      const gwFixtures: FixtureRaw[] = fixturesRes.ok ? await fixturesRes.json() : [fixture];
      const currentFixture = gwFixtures.find((fx) => fx.id === fixture.id) || fixture;
      const fixtureSavesStat = currentFixture.stats?.find((stat) => stat.identifier === "saves");
      const elements: LivePlayerEntry[] = data.elements || [];

      const homeTeamName = teamCache.get(fixture.team_h)?.name || `Team ${fixture.team_h}`;
      const awayTeamName = teamCache.get(fixture.team_a)?.name || `Team ${fixture.team_a}`;
      const homeTeamShort = teamCache.get(fixture.team_h)?.shortName || homeTeamName;
      const awayTeamShort = teamCache.get(fixture.team_a)?.shortName || awayTeamName;

      interface SideRecord { name: string; value: number; extra?: string; highlight?: boolean }
      const homeStats: Record<string, SideRecord[]> = {};
      const awayStats: Record<string, SideRecord[]> = {};

      const addStat = (
        side: Record<string, SideRecord[]>,
        key: string,
        name: string,
        value: number,
        extra?: string,
        highlight?: boolean
      ) => {
        if (value > 0) {
          if (!side[key]) side[key] = [];
          side[key].push({ name, value, extra, highlight });
        }
      };

      const priorFixturesByTeam = new Map<number, FixtureRaw[]>();
      priorFixturesByTeam.set(
        fixture.team_h,
        getPriorFinishedFixturesForTeam(gwFixtures, fixture.team_h, fixture)
      );
      priorFixturesByTeam.set(
        fixture.team_a,
        getPriorFinishedFixturesForTeam(gwFixtures, fixture.team_a, fixture)
      );

      const elementSummaryById = new Map<number, any>();
      async function getElementSummary(playerId: number): Promise<any> {
        if (elementSummaryById.has(playerId)) return elementSummaryById.get(playerId);
        try {
          const summaryRes = await fetch(`/api/fpl/element-summary/${playerId}/?v=${Date.now()}`, { cache: "no-store" });
          if (!summaryRes.ok) {
            elementSummaryById.set(playerId, null);
            return null;
          }
          const summary = await summaryRes.json();
          elementSummaryById.set(playerId, summary);
          return summary;
        } catch {
          elementSummaryById.set(playerId, null);
          return null;
        }
      }

      for (const el of elements) {
        const fixtureExplain = (el.explain || []).find(
          (e) => e.fixture === fixture.id
        );
        if (!fixtureExplain) continue;

        const playerInfo = playerCache.get(el.id);
        if (!playerInfo) continue;

        const isHome = playerInfo.team === fixture.team_h;
        const isAway = playerInfo.team === fixture.team_a;
        if (!isHome && !isAway) continue;

        const side = isHome ? homeStats : awayStats;
        const name = playerInfo.name;
        const teamId = isHome ? fixture.team_h : fixture.team_a;
        const priorFixtures = priorFixturesByTeam.get(teamId) || [];
        let priorHistoryRows: any[] = [];
        if (priorFixtures.length > 0) {
          const summary = await getElementSummary(el.id);
          const historyRows = Array.isArray(summary?.history) ? summary.history : [];
          const priorIds = new Set(priorFixtures.map((fx) => Number(fx.id)));
          priorHistoryRows = historyRows.filter((r: any) => priorIds.has(Number(r.fixture)));
        }

        // Build a stats map from this fixture's explain entry
        const statsMap: Record<string, number> = {};
        for (const s of fixtureExplain.stats) {
          statsMap[s.identifier] = Number(s.value ?? 0);
        }
        // BPS lives in el.stats (not in explain)
        const cumulativeBps = Number(el.stats?.bps ?? 0);
        const bps = priorHistoryRows.length > 0
          ? computeFixtureScopedBps(cumulativeBps, priorHistoryRows)
          : cumulativeBps;

        addStat(side, "goals_scored", name, statsMap.goals_scored ?? 0);
        addStat(side, "assists", name, statsMap.assists ?? 0);
        addStat(side, "yellow_cards", name, statsMap.yellow_cards ?? 0);
        addStat(side, "red_cards", name, statsMap.red_cards ?? 0);

        const fixtureSaveRows = isHome ? fixtureSavesStat?.h : fixtureSavesStat?.a;
        const fixtureSaves =
          fixtureSaveRows?.find((row) => row.element === el.id)?.value ?? 0;
        addStat(side, "saves", name, fixtureSaves);

        addStat(side, "bps", name, bps);

        // DEFCON: non-GK players only
        // Defensive stats (like BPS) live in el.stats, not in the per-fixture explain
        const pos = playerInfo.position;
        if (pos !== 1) {
          const cbi = Number(el.stats?.clearances_blocks_interceptions ?? 0);
          const tack = Number(el.stats?.tackles ?? 0);
          const rec = Number(el.stats?.recoveries ?? 0);
          const rawDc = priorHistoryRows.length > 0
            ? computeFixtureScopedDefconRaw(pos, cbi, tack, rec, priorHistoryRows)
            : (pos === 2 ? (cbi + tack) : (cbi + tack + rec));
          const threshold = pos === 2 ? 10 : 12;
          if (rawDc > 0) {
            const achieved = rawDc >= threshold;
            addStat(side, "defcon", name, rawDc, `${rawDc}/${threshold}`, achieved);
          }
        }
      }

      const hs = fixture.team_h_score ?? 0;
      const awayScore = fixture.team_a_score ?? 0;
      const scoreText =
        fixture.started || fixture.finished ? `${hs} - ${awayScore}` : "vs";

      const statSections: Array<{ key: string; label: string }> = [
        { key: "goals_scored", label: "Goals Scored" },
        { key: "assists", label: "Assists" },
        { key: "yellow_cards", label: "Yellow Cards" },
        { key: "red_cards", label: "Red Cards" },
        { key: "saves", label: "Saves" },
        { key: "bps", label: "Bonus Points System" },
        { key: "defcon", label: "DEFCON" },
      ];

      const esc = (s: string) =>
        s
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;");

      let html = `
        <div class="match-detail-header">
          <span>${esc(homeTeamName)}</span>
          <span class="match-detail-score-badge">${scoreText}</span>
          <span>${esc(awayTeamName)}</span>
        </div>
        <div class="match-detail-scroll">
      `;

      for (const { key, label } of statSections) {
        const homePlayers = homeStats[key] || [];
        const awayPlayers = awayStats[key] || [];
        if (homePlayers.length === 0 && awayPlayers.length === 0) continue;

        html += `
          <div class="player-modal-bps-table">
            <h3 class="player-modal-section-title">${esc(label)}</h3>
            <div class="bps-table-wrapper">
              <table class="bps-table">
                <thead>
                  <tr>
                    <th>${esc(homeTeamShort)}</th>
                    <th>${esc(awayTeamShort)}</th>
                  </tr>
                </thead>
                <tbody>
                  ${(() => {
                    const maxRows = Math.max(homePlayers.length, awayPlayers.length);
                    const homeSorted = [...homePlayers].sort((a, b) => b.value - a.value);
                    const awaySorted = [...awayPlayers].sort((a, b) => b.value - a.value);

                    // For BPS: top 3 + ties across the entire match (both teams combined)
                    const isBps = key === "bps";
                    let bpsThreshold = Infinity;
                    if (isBps) {
                      const allBps = [...homeSorted, ...awaySorted].sort((a, b) => b.value - a.value);
                      if (allBps.length > 0) {
                        bpsThreshold = allBps[Math.min(2, allBps.length - 1)].value;
                      }
                    }

                    let rows = "";
                    for (let i = 0; i < maxRows; i++) {
                      const h = homeSorted[i];
                      const a = awaySorted[i];
                      const hGreen = h ? (isBps ? h.value >= bpsThreshold : !!h.highlight) : false;
                      const aGreen = a ? (isBps ? a.value >= bpsThreshold : !!a.highlight) : false;
                      rows += `<tr>
                        <td><div class="bps-cell">${h ? `<span class="bps-player${hGreen ? " bps-player--green" : ""}">${esc(h.name)}</span><span class="bps-score${hGreen ? " bps-score--green" : ""}">${esc(h.extra ?? String(h.value))}</span>` : ""}</div></td>
                        <td><div class="bps-cell">${a ? `<span class="bps-player${aGreen ? " bps-player--green" : ""}">${esc(a.name)}</span><span class="bps-score${aGreen ? " bps-score--green" : ""}">${esc(a.extra ?? String(a.value))}</span>` : ""}</div></td>
                      </tr>`;
                    }
                    return rows;
                  })()}
                </tbody>
              </table>
            </div>
          </div>
        `;
      }

      html += `</div>`;
      matchDetailContent.innerHTML = html;
    } catch {
      matchDetailContent.innerHTML = `<div class="fixtures-error">Error loading match details.</div>`;
    }
  }

  async function openFixturesModal(targetGw?: number) {
    if (!fixturesModal || !fixturesModalContent) return;

    const availableGameweeks = getFixturesModalAvailableGameweeks();
    const selectedGw = targetGw !== undefined ? targetGw : parseInt(gwFilterSelect.value);
    const gw = resolveGameweekSelection(availableGameweeks, selectedGw);

    if (!gw) {
      fixturesModalContent.innerHTML = `<div class="fixtures-error">Please select a gameweek first.</div>`;
      fixturesModal.classList.add("is-open");
      return;
    }

    gwFilterSelect.value = String(gw);
    const { previous: previousGw, next: nextGw } = getGameweekNeighbors(availableGameweeks, gw);
    const requestId = ++fixturesModalRequestId;

    fixturesModalContent.innerHTML = `${renderFixturesModalHeader(gw, previousGw, nextGw)}<div class="fixtures-loading">Loading fixtures…</div>`;
    fixturesModal.classList.add("is-open");
    attachFixturesGwNavHandlers(previousGw, nextGw, requestId);

    try {
      const res = await fetch(
        `/api/fpl/fixtures?event=${gw}&v=${Date.now()}`,
        { cache: "no-store" }
      );
      if (requestId !== fixturesModalRequestId) return;
      if (!res.ok) throw new Error("Failed to fetch fixtures");
      const fixtures: FixtureRaw[] = await res.json();

      if (!fixtures || fixtures.length === 0) {
        fixturesModalContent.innerHTML = `${renderFixturesModalHeader(gw, previousGw, nextGw)}<div class="fixtures-empty">No fixtures found for GW${gw}.</div>`;
        attachFixturesGwNavHandlers(previousGw, nextGw, requestId);
        return;
      }

      const esc = (s: string) =>
        s
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;");

      let html = `${renderFixturesModalHeader(gw, previousGw, nextGw)}<div class="fixtures-list">`;
      let lastDateLabel = "";

      for (const f of fixtures) {
        const dateLabel = f.kickoff_time
          ? new Date(f.kickoff_time).toLocaleDateString("en-GB", {
              weekday: "long",
              day: "numeric",
              month: "long",
              year: "numeric",
            })
          : "Date TBC";

        if (dateLabel !== lastDateLabel) {
          html += `<div class="fixture-date-header">${esc(dateLabel)}</div>`;
          lastDateLabel = dateLabel;
        }

        const homeTeam = esc(teamCache.get(f.team_h)?.name || `Team ${f.team_h}`);
        const awayTeam = esc(teamCache.get(f.team_a)?.name || `Team ${f.team_a}`);

        let scoreHtml: string;
        if (f.started || f.finished) {
          const hs = f.team_h_score ?? 0;
          const awayScore = f.team_a_score ?? 0;
          scoreHtml = `<span class="fixture-score">${hs} - ${awayScore}</span>`;
        } else {
          const time = f.kickoff_time
            ? new Date(f.kickoff_time).toLocaleTimeString("en-GB", {
                hour: "2-digit",
                minute: "2-digit",
              })
            : "TBC";
          scoreHtml = `<span class="fixture-score fixture-score--upcoming">${time}</span>`;
        }

        html += `
          <button class="fixture-row" data-fixture-id="${f.id}" type="button">
            <span class="fixture-team fixture-team--home">${homeTeam}</span>
            ${scoreHtml}
            <span class="fixture-team fixture-team--away">${awayTeam}</span>
          </button>
        `;
      }

      html += `</div>`;
      fixturesModalContent.innerHTML = html;
      attachFixturesGwNavHandlers(previousGw, nextGw, requestId);

      // Attach click handlers to fixture rows
      fixturesModalContent.querySelectorAll(".fixture-row").forEach((row) => {
        row.addEventListener("click", () => {
          const fixtureId = parseInt(
            (row as HTMLElement).dataset.fixtureId || "0"
          );
          const fixture = fixtures.find((f) => f.id === fixtureId);
          if (fixture) openMatchDetail(fixture, gw);
        });
      });
    } catch {
      if (requestId !== fixturesModalRequestId) return;
      fixturesModalContent.innerHTML = `${renderFixturesModalHeader(gw, previousGw, nextGw)}<div class="fixtures-error">Error loading fixtures.</div>`;
      attachFixturesGwNavHandlers(previousGw, nextGw, requestId);
    }
  }

  document.getElementById("fixtures-btn")?.addEventListener("click", () => openFixturesModal());
  document.getElementById("close-match-detail-modal")?.addEventListener("click", closeMatchDetailModal);

  // Close fixtures modals on backdrop click
  fixturesModal?.addEventListener("click", (e) => {
    if (e.target === fixturesModal) closeFixturesModal();
  });
  matchDetailModal?.addEventListener("click", (e) => {
    if (e.target === matchDetailModal) closeMatchDetailModal();
  });

  // Initialize GW Points Modal
  const gwPointsModal = initGWPointsModal('gw-points-modal');

  function populateGWSelector(currentGW: number) {
    gwFilterSelect.innerHTML = '';
    for (let i = 1; i <= 38; i++) {
      const option = document.createElement('option');
      option.value = String(i);
      option.textContent = `GW ${i}`;
      if (i === currentGW) option.selected = true;
      gwFilterSelect.appendChild(option);
    }
  }

  function positionLabel(elementType: number): string {
    if (elementType === 1) return "GK";
    if (elementType === 2) return "DEF";
    if (elementType === 3) return "MID";
    return "FWD";
  }

  function getTeamGwStatusLocal(teamId: number, gw: number) {
    return getTeamGwStatus(teamStatusCache, teamId, gw);
  }

  function getPlayerLiveComputedLocal(playerId: number, teamId: number, gw: number) {
    return getPlayerLiveComputed({
      playerId,
      teamId,
      gw,
      livePointsCache,
      projectedBonusCache,
      teamStatusCache,
      bonusConfirmedOnProvisional: false
    });
  }

  async function getHistoricPlayerComputed(playerId: number, gw: number) {
    const summaryRes = await fetch(`/api/fpl/element-summary/${playerId}/?v=${Date.now()}`, {
      cache: "no-store"
    });

    if (!summaryRes.ok) {
      throw new Error(`Failed to load historic points for player ${playerId}`);
    }

    const summary = await summaryRes.json();
    const historyRows = Array.isArray(summary?.history) ? summary.history : [];

    const gwRows = historyRows.filter((row: any) => Number(row?.round) === Number(gw));
    const totalPoints = gwRows.reduce((sum: number, row: any) => sum + (Number(row?.total_points) || 0), 0);
    const minutes = gwRows.reduce((sum: number, row: any) => sum + (Number(row?.minutes) || 0), 0);

    return {
      summary,
      gwRows,
      minutes,
      status: "Fin",
      liveTotal: totalPoints
    };
  }
  async function mapWithConcurrency<T, R>(
    items: T[],
    limit: number,
    fn: (item: T, index: number) => Promise<R | null>,
    onProgress?: (completed: number, total: number) => void
  ): Promise<(R | null)[]> {
    const results: (R | null)[] = [];
    let currentIndex = 0;
    let completed = 0;

    async function worker() {
      while (currentIndex < items.length) {
        const index = currentIndex++;
        const item = items[index];
        try {
          results[index] = await fn(item, index);
        } catch (e) {
          console.error(`Error processing item ${index}:`, e);
          results[index] = null;
        }
        completed++;
        if (onProgress) {
          onProgress(completed, items.length);
        }
      }
    }

    const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
    await Promise.all(workers);
    return results;
  }

  async function fetchBootstrapData(cacheBuster?: string) {
    try {
      const v = cacheBuster || Date.now().toString();
      const res = await fetch(`/api/fpl/bootstrap-static?v=${v}`, { cache: "no-store" });
      if (!res.ok) {
        if (res.status === 503) {
          const body = await res.json().catch(() => ({}));
          if (body && body.fplUpdating && typeof window.showFplUpdatingBanner === 'function') {
            window.showFplUpdatingBanner();
          }
        }
        throw new Error("Failed to fetch bootstrap data");
      }
      const data = await res.json();

      data.elements.forEach((player: any) => {
        playerCache.set(player.id, {
          name: player.web_name,
          position: player.element_type,
          team: player.team,
          availabilityStatus: player.status,
          chanceOfPlayingThisRound: player.chance_of_playing_this_round ?? null
        });
      });

      data.teams.forEach((team: any) => {
        teamCache.set(team.id, {
          name: team.name,
          shortName: team.short_name
        });
      });

      const activeEvent = data.events.filter((e: any) => new Date(e.deadline_time) < new Date()).pop();
      latestGW = activeEvent ? activeEvent.id : 1;

      populateGWSelector(latestGW);

      return data;
    } catch (e) {
      console.error("Error fetching bootstrap data:", e);
      return null;
    }
  }

  async function fetchManagerLive(entryId: number, gw: number, cacheBuster?: string) {
    try {
      const cacheKey = `${entryId}:${gw}`;
      let rawData = managerDataCache.get(cacheKey);

      const v = cacheBuster || '';


      if (!rawData) {
         const [picksRes, summaryRes, historyRes] = await Promise.all([
          fetch(`/api/fpl/entry/${entryId}/event/${gw}/picks?v=${v}`, { cache: "no-store" }),
          fetch(`/api/fpl/entry/${entryId}?v=${v}`, { cache: "no-store" }),
          fetch(`/api/fpl/entry/${entryId}/history?v=${v}`, { cache: "no-store" })
        ]);

        if (!picksRes.ok || !summaryRes.ok || !historyRes.ok) {
          throw new Error("Failed to fetch manager data");
        }

        const picksData = await picksRes.json();
        const summaryData = await summaryRes.json();
        const historyData = await historyRes.json();
        
        rawData = { picksData, summaryData, historyData };
        managerDataCache.set(cacheKey, rawData);
      }

      const { picksData, summaryData, historyData } = rawData;

      const chipName = (historyData.chips || []).find((c: any) => c.event === gw)?.name || "";
      const chipCode =
        chipName === "bboost" ? "BB" :
        chipName === "3xc" ? "TC" :
        chipName === "wildcard" ? "WC" :
        chipName === "freehit" ? "FH" :
        "None";

      const rawPicks = Array.isArray(picksData.picks) ? picksData.picks : [];
      const rawAutoSubs = Array.isArray((picksData as any).automatic_subs)
        ? (picksData as any).automatic_subs
        : [];

      const subInIds = new Set<number>(rawAutoSubs.map((s: any) => Number(s.element_in)).filter(Boolean));
      const subOutIds = new Set<number>(rawAutoSubs.map((s: any) => Number(s.element_out)).filter(Boolean));


      const picks = await Promise.all(rawPicks.map(async (p: any) => {
        const player = playerCache.get(p.element) || { name: "Unknown", position: 4, team: 0 };
        const teamId = Number(player.team) || 0;
        const teamInfo = teamCache.get(teamId) || { shortName: "???" as string };

        let minutes = 0;
        let status = "NS";
        let liveTotal = 0;

        if (Number(gw) === Number(latestGW)) {
          const computed = getPlayerLiveComputedLocal(p.element, teamId, gw);
          minutes = computed.minutes;
          status = computed.status;
          liveTotal = computed.liveTotal;
        } else {
          try {
            const historic = await getHistoricPlayerComputed(Number(p.element), gw);
            minutes = historic.minutes;
            status = "Fin";
            liveTotal = historic.liveTotal;
          } catch (e) {
            console.warn(`Failed to load historic points for player ${p.element} GW${gw}`, e);
          }
        }

        return {
          playerId: Number(p.element),
          position: Number(p.position),
          is_captain: !!(p.is_captain ?? p.iscaptain) || Number(p.multiplier) >= 2,
          is_vice_captain: !!(p.is_vice_captain ?? p.isvicecaptain),
          web_name: player.name || "Unknown",
          teamShort: teamInfo.shortName,
          teamId,
          playingPosition: positionLabel(player.position),
          chanceOfPlayingThisRound: player.chanceOfPlayingThisRound ?? null,
          minutes,
          status,
          liveTotal
        };
      }));

      const computedTeam = applyAutoSubsAndMultipliers(picks, chipCode);

      const finalTeam = computedTeam.map(p => {
        // Prefer locally computed autosub state (works during live GW)
        if (p.autoSubStatus === "IN" || p.autoSubStatus === "OUT") return p;

        // Fallback to API automatic_subs (useful for completed/past GW consistency)
        const apiStatus = subOutIds.has(p.playerId) ? "OUT" : subInIds.has(p.playerId) ? "IN" : null;
        return { ...p, autoSubStatus: apiStatus };
      });


      const livePointsBeforeHits = finalTeam.reduce((sum, p) => sum + (p.liveTotal * (p.multiplier || 0)), 0)
        + computeSpeculativePointsAdjustment(finalTeam, chipCode, fixturesCache);

      const historyRows = Array.isArray(historyData.current) ? historyData.current : [];
      const transferCost =
        Number(historyRows.find((h: any) => Number(h.event) === Number(gw))?.event_transfers_cost) || 0;

      const liveNet = livePointsBeforeHits - transferCost;

      // =========================
      // LEFT TO PLAY (LtP)
      // Base sum: effective players (multiplier > 0) who still have fixtures to play.
      // DGW-aware via computePlayerLtpContribution; blank-GW starters correctly
      // return 0 (no fixture in fixturesCache).
      // Speculative subs are handled by computeSpeculativeLtpSubs which is the
      // single source of truth shared with the Leagues page.
      // =========================
      let ltp = finalTeam.reduce((sum, p) => {
        if (p.availabilityStatus === "s") return sum;
        return sum + computePlayerLtpContribution(p.teamId, p.minutes, p.multiplier ?? 0, fixturesCache);
      }, 0);

      ltp += computeSpeculativeLtpSubs(finalTeam, chipCode, fixturesCache);

      // =========================
      // TOTAL POINTS (projected)
      // =========================
      let totalPoints = 0;

      if (Number(gw) === Number(latestGW)) {
        const prevGw = Number(gw) - 1;
        const prevRow =
          prevGw >= 1
            ? historyRows.find((h: any) => Number(h.event) === prevGw)
            : null;

        const startOverall = Number(prevRow?.total_points) || 0;
        totalPoints = startOverall + liveNet;
      } else {
        const gwRow = historyRows.find((h: any) => Number(h.event) === Number(gw));
        totalPoints = Number(gwRow?.total_points) || 0;
      }

      const captainPick = rawPicks.find((p: any) => p.is_captain);
      const vcPick = rawPicks.find((p: any) => p.is_vice_captain);
      const captainPlayer = captainPick ? playerCache.get(captainPick.element) : null;
      const vcPlayer = vcPick ? playerCache.get(vcPick.element) : null;

      return {
        entryId,
        managerName: `${summaryData.player_first_name || ""} ${summaryData.player_last_name || ""}`.trim(),
        teamName: summaryData.name || "",
        chipPlayed: chipCode === "None" ? "" : chipCode,
        isTripleCaptain: chipCode === "TC",
        transferCost,
        livePointsBeforeHits,
        livePoints: liveNet,
        ltp,
        totalPoints,
        captainId: captainPick?.element || 0,
        captainName: captainPlayer?.name || '',
        vcId: vcPick?.element || 0,
        vcName: vcPlayer?.name || ''
      };
    } catch (e) {
      console.error(`Error fetching live data for manager ${entryId}:`, e);
      return null;

    }
  }

  function getPlayerFixtures(teamId: number): FixtureInfo[] {
  return fixturesCache
    .filter(f => f.team_h === teamId || f.team_a === teamId)
    .sort((a, b) => {
      const aTime = a.kickoff_time ? new Date(a.kickoff_time).getTime() : 0;
      const bTime = b.kickoff_time ? new Date(b.kickoff_time).getTime() : 0;
      return aTime - bTime;
    });
}

  type FixtureLike = {
    id: number;
    team_h: number;
    team_a: number;
    finished: boolean;
    finished_provisional: boolean;
    kickoff_time?: string;
  };

  function getFixtureTimeMs(fixture: FixtureLike): number {
    if (!fixture.kickoff_time) return Number.NaN;
    const ts = new Date(fixture.kickoff_time).getTime();
    return Number.isFinite(ts) ? ts : Number.NaN;
  }

  function getPriorFinishedFixturesForTeam<T extends FixtureLike>(
    fixtures: T[],
    teamId: number,
    currentFixture: T
  ): T[] {
    const currentTs = getFixtureTimeMs(currentFixture);
    return fixtures.filter((fx) => {
      if (fx.id === currentFixture.id) return false;
      if (!(fx.team_h === teamId || fx.team_a === teamId)) return false;
      if (!(fx.finished || fx.finished_provisional)) return false;

      const ts = getFixtureTimeMs(fx);
      if (Number.isFinite(currentTs) && Number.isFinite(ts)) {
        if (ts < currentTs) return true;
        if (ts > currentTs) return false;
      }
      // Fallback for identical/missing kickoff times.
      return fx.id < currentFixture.id;
    });
  }

  function computeFixtureScopedBps(
    cumulativeBps: number,
    priorFixturesHistoryRows: any[]
  ): number {
    const priorBps = priorFixturesHistoryRows.reduce((sum, row) => sum + Number(row?.bps || 0), 0);
    return Math.max(0, cumulativeBps - priorBps);
  }

  function computeFixtureScopedDefconRaw(
    position: number,
    cumulativeCbi: number,
    cumulativeTackles: number,
    cumulativeRecoveries: number,
    priorFixturesHistoryRows: any[]
  ): number {
    if (position === 1) return 0;
    const priorCbi = priorFixturesHistoryRows.reduce((sum, row) => sum + Number(row?.clearances_blocks_interceptions || 0), 0);
    const priorTackles = priorFixturesHistoryRows.reduce((sum, row) => sum + Number(row?.tackles || 0), 0);
    const priorRecoveries = priorFixturesHistoryRows.reduce((sum, row) => sum + Number(row?.recoveries || 0), 0);

    const cbi = Math.max(0, cumulativeCbi - priorCbi);
    const tackles = Math.max(0, cumulativeTackles - priorTackles);
    const recoveries = Math.max(0, cumulativeRecoveries - priorRecoveries);
    return position === 2 ? (cbi + tackles) : (cbi + tackles + recoveries);
  }

  function calculateDefcon(position: number, defensiveContribution: number): { points: number; threshold: number } {
    if (position === 1) return { points: 0, threshold: 0 };
    const threshold = position === 2 ? 10 : 12;
    const points = defensiveContribution >= threshold ? 2 : 0;
    return { points, threshold };
  }

  function buildStatsFromExplain(statsRows: any[]): LiveStats {
  const base: LiveStats = {
    points: 0,
    bonus: 0,
    minutes: 0,
    bps: 0,
    goals_scored: 0,
    assists: 0,
    clean_sheets: 0,
    goals_conceded: 0,
    own_goals: 0,
    penalties_saved: 0,
    penalties_missed: 0,
    yellow_cards: 0,
    red_cards: 0,
    saves: 0,
    clearances_blocks_interceptions: 0,
    recoveries: 0,
    tackles: 0,
    defensive_contribution: 0
  };

  if (!Array.isArray(statsRows)) return base;

  statsRows.forEach((row: any) => {
    const key = row?.identifier as keyof LiveStats;
    if (!key) return;
    if (key in base) {
      (base as any)[key] = Number(row?.value || 0);
    }
  });

  return base;
}

function getFixtureProjectedBonus(fixture: FixtureInfo, playerId: number): number {
  const stats = (fixture as any).stats;
  const bpsStat = Array.isArray(stats) ? stats.find((s: any) => s?.identifier === "bps") : null;
  if (!bpsStat) return 0;

  const h = Array.isArray(bpsStat.h) ? bpsStat.h : [];
  const a = Array.isArray(bpsStat.a) ? bpsStat.a : [];
  const rows = [...h, ...a]
    .map((row: any) => ({
      element: Number(row?.element),
      value: Number(row?.value)
    }))
    .filter(row => Number.isFinite(row.element) && Number.isFinite(row.value));

  return bonusFromBpsRows(rows).get(playerId) || 0;
}

function buildBreakdownRows(
  stats: LiveStats,
  position: number,
  isFinished: boolean,
  projBonus: number
) {
  const isGK = position === 1;
  const isDef = position === 2;
  const defcon = calculateDefcon(position, stats.defensive_contribution);

  return [
    { label: "Minutes", value: stats.minutes, points: stats.minutes >= 60 ? 2 : (stats.minutes > 0 ? 1 : 0), show: true },
    { label: "Goals", value: stats.goals_scored, points: getGoalPoints(position, stats.goals_scored), show: stats.goals_scored > 0 },
    { label: "Assists", value: stats.assists, points: stats.assists * 3, show: stats.assists > 0 },
    { label: "Clean Sheet", value: stats.clean_sheets, points: getCleanSheetPoints(position, stats.clean_sheets), show: stats.clean_sheets > 0 && getCleanSheetPoints(position, stats.clean_sheets) > 0 },
    { label: "Goals Conceded", value: stats.goals_conceded, points: (isGK || isDef) ? -Math.floor(stats.goals_conceded / 2) : 0, show: (isGK || isDef) && stats.goals_conceded >= 2 },
    { label: "Saves", value: stats.saves, points: Math.floor(stats.saves / 3), show: isGK && stats.saves > 0 },
    { label: "Pen Saved", value: stats.penalties_saved, points: stats.penalties_saved * 5, show: stats.penalties_saved > 0 },
    { label: "Pen Missed", value: stats.penalties_missed, points: stats.penalties_missed * -2, show: stats.penalties_missed > 0 },
    { label: "Own Goals", value: stats.own_goals, points: stats.own_goals * -2, show: stats.own_goals > 0 },
    { label: "Yellow Card", value: stats.yellow_cards, points: stats.yellow_cards * -1, show: stats.yellow_cards > 0 },
    { label: "Red Card", value: stats.red_cards, points: stats.red_cards * -3, show: stats.red_cards > 0 },
    { label: "Bonus", value: stats.bonus || projBonus, points: stats.bonus || projBonus, show: (stats.bonus > 0) || (projBonus > 0 && isFinished) },
    {
      label: "DEFCON",
      value: `${stats.defensive_contribution}/${defcon.threshold}`,
      points: defcon.points,
      show: !isGK && stats.minutes > 0,
      isProgress: true
    }
  ];
}

  function buildStatsFromHistoryRow(row: any): LiveStats {
    return {
      points: Number(row?.total_points || 0),
      bonus: Number(row?.bonus || 0),
      minutes: Number(row?.minutes || 0),
      bps: Number(row?.bps || 0),
      goals_scored: Number(row?.goals_scored || 0),
      assists: Number(row?.assists || 0),
      clean_sheets: Number(row?.clean_sheets || 0),
      goals_conceded: Number(row?.goals_conceded || 0),
      own_goals: Number(row?.own_goals || 0),
      penalties_saved: Number(row?.penalties_saved || 0),
      penalties_missed: Number(row?.penalties_missed || 0),
      yellow_cards: Number(row?.yellow_cards || 0),
      red_cards: Number(row?.red_cards || 0),
      saves: Number(row?.saves || 0),
      clearances_blocks_interceptions: Number(row?.clearances_blocks_interceptions || 0),
      recoveries: Number(row?.recoveries || 0),
      tackles: Number(row?.tackles || 0),
      defensive_contribution: Number(row?.defensive_contribution || 0)
    };
  }

  function makeFixtureKey(round: number, opponentTeamId: number, wasHome: boolean) {
    return `${round}:${opponentTeamId}:${wasHome ? 'H' : 'A'}`;
  }

  function normalizeBpsRows(rows: any[], teamId: number): BpsEntry[] {
    if (!Array.isArray(rows)) return [];

    const mapped = rows
      .map((row: any) => {
        const playerId = Number(row?.element);
        const value = Number(row?.value);
        const player = playerCache.get(playerId);

        if (!Number.isFinite(playerId) || !Number.isFinite(value)) return null;
        if (player && player.team !== teamId) return null;

        return { name: player?.name || "Unknown", value };
      })
      .filter((row): row is BpsEntry => !!row);

    mapped.sort((a, b) => b.value - a.value);
    return mapped.slice(0, BPS_LIMIT);
  }

  function renderBpsCell(entry?: BpsEntry) {
    if (!entry) {
      return `<span class="bps-empty">—</span>`;
    }

    return `
      <span class="bps-player">${entry.name}</span>
      <span class="bps-score">${entry.value}</span>
    `;
  }

  function renderFixtureBpsTable(fixture: FixtureInfo | null) {
    const title = `<h3 class="player-modal-section-title">Live BPS</h3>`;

    if (!fixture) {
      return `
        <div class="player-modal-bps-table">
          ${title}
          <div class="bps-table-empty">Fixture data unavailable.</div>
        </div>
      `;
    }

    const stats = (fixture as any).stats;
    const bpsStat = Array.isArray(stats) ? stats.find((s: any) => s?.identifier === "bps") : null;

    if (!bpsStat) {
      const message = fixture.started
        ? "Live BPS updates unavailable."
        : "BPS updates available when the match starts.";

      return `
        <div class="player-modal-bps-table">
          ${title}
          <div class="bps-table-empty">${message}</div>
        </div>
      `;
    }

    const home = normalizeBpsRows(bpsStat.h, fixture.team_h);
    const away = normalizeBpsRows(bpsStat.a, fixture.team_a);

    if (home.length === 0 && away.length === 0) {
      return `
        <div class="player-modal-bps-table">
          ${title}
          <div class="bps-table-empty">No live BPS yet.</div>
        </div>
      `;
    }

    const homeTeam = teamCache.get(fixture.team_h)?.shortName || "Home";
    const awayTeam = teamCache.get(fixture.team_a)?.shortName || "Away";
    const maxRows = Math.max(home.length, away.length);

    let rows = "";
    for (let i = 0; i < maxRows; i++) {
      rows += `
        <tr>
          <td><div class="bps-cell">${renderBpsCell(home[i])}</div></td>
          <td><div class="bps-cell">${renderBpsCell(away[i])}</div></td>
        </tr>
      `;
    }

    return `
      <div class="player-modal-bps-table">
        ${title}
        <div class="bps-table-wrapper">
          <table class="bps-table">
            <thead>
              <tr>
                <th>${homeTeam}</th>
                <th>${awayTeam}</th>
              </tr>
            </thead>
            <tbody>
              ${rows}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  function computeRawDefcon(stats: LiveStats, position: number): number {
    if (position === 1) return 0;
    const cbit = stats.clearances_blocks_interceptions + stats.tackles;
    if (position === 2) return cbit;
    return cbit + stats.recoveries;
  }

  /**
   * For DGW teams: fetch element-summary for each non-GK player on the team
   * and compute per-fixture DEFCON by subtracting finished prior-fixture stats
   * from the cumulative GW totals in livePointsCache.
   *
   * Returns a Map<playerId, rawDefconValue> for this specific fixture, or null
   * if there are no previous finished fixtures to subtract (non-DGW case).
   *
   * Results are cached in perFixtureDefconCache (cleared on cache refresh).
   */
  async function fetchPerFixtureDefconMap(
    teamId: number,
    previousFinishedFixtures: FixtureInfo[]
  ): Promise<Map<number, number>> {
    const cacheKey = `${teamId}:${previousFinishedFixtures.map(f => f.id).sort((a, b) => a - b).join(',')}`;
    const cached = perFixtureDefconCache.get(cacheKey);
    if (cached) return cached;

    const result = new Map<number, number>();

    // Collect all non-GK players for this team with IDs
    const teamPlayers = [...playerCache.entries()]
      .filter(([, p]) => p.team === teamId && p.position !== 1)
      .map(([id, p]) => ({ id, position: p.position }));

    await mapWithConcurrency(teamPlayers, DEFCON_SUMMARY_CONCURRENCY, async (player) => {
      const cumStats = livePointsCache.get(player.id);

      let prevCBI = 0, prevTackles = 0, prevRecoveries = 0;

      try {
        const res = await fetch(`/api/fpl/element-summary/${player.id}/?v=${Date.now()}`);
        if (res.ok) {
          const summary = await res.json();
          const historyRows = Array.isArray(summary.history) ? summary.history : [];
          for (const prevFx of previousFinishedFixtures) {
            const hist = historyRows.find((r: any) => Number(r.fixture) === prevFx.id);
            if (hist) {
              prevCBI += Number(hist.clearances_blocks_interceptions || 0);
              prevTackles += Number(hist.tackles || 0);
              prevRecoveries += Number(hist.recoveries || 0);
            }
          }
        }
      } catch {
        // Fall back to 0 subtraction (cumulative used as-is)
      }

      const cumulativeCBI = cumStats ? (cumStats.clearances_blocks_interceptions || 0) : 0;
      const cumulativeTackles = cumStats ? (cumStats.tackles || 0) : 0;
      const cumulativeRecoveries = cumStats ? (cumStats.recoveries || 0) : 0;

      const cbi = Math.max(0, cumulativeCBI - prevCBI);
      const tackles = Math.max(0, cumulativeTackles - prevTackles);
      const recoveries = Math.max(0, cumulativeRecoveries - prevRecoveries);

      const rawDefcon = player.position === 2
        ? (cbi + tackles)
        : (cbi + tackles + recoveries);

      result.set(player.id, rawDefcon);
    });

    perFixtureDefconCache.set(cacheKey, result);
    return result;
  }

  function buildDefconRows(teamId: number, overrideMap?: Map<number, number>): BpsEntry[] {
    const entries: BpsEntry[] = [];
    if (overrideMap) {
      // Per-fixture data: iterate the override map (covers all non-GK team players)
      for (const [playerId, value] of overrideMap) {
        const player = playerCache.get(playerId);
        if (!player || player.team !== teamId || player.position === 1) continue;
        if (value === 0) continue;
        entries.push({ name: player.name, value });
      }
    } else {
      // Default: cumulative GW stats from livePointsCache
      for (const [playerId, stats] of livePointsCache) {
        const player = playerCache.get(playerId);
        if (!player || player.team !== teamId || player.position === 1) continue;
        const value = computeRawDefcon(stats, player.position);
        if (value === 0) continue;
        entries.push({ name: player.name, value });
      }
    }
    entries.sort((a, b) => b.value - a.value);
    return entries.slice(0, BPS_LIMIT);
  }

  function renderFixtureDefconTable(
    fixture: FixtureInfo | null,
    homeOverrideMap?: Map<number, number>,
    awayOverrideMap?: Map<number, number>
  ) {
    const title = `<h3 class="player-modal-section-title">Live DEFCONs</h3>`;

    if (!fixture) {
      return `
        <div class="player-modal-bps-table">
          ${title}
          <div class="bps-table-empty">Fixture data unavailable.</div>
        </div>
      `;
    }

    if (!fixture.started) {
      return `
        <div class="player-modal-bps-table">
          ${title}
          <div class="bps-table-empty">DEFCON updates available when the match starts.</div>
        </div>
      `;
    }

    const home = buildDefconRows(fixture.team_h, homeOverrideMap);
    const away = buildDefconRows(fixture.team_a, awayOverrideMap);

    if (home.length === 0 && away.length === 0) {
      return `
        <div class="player-modal-bps-table">
          ${title}
          <div class="bps-table-empty">No live DEFCON data yet.</div>
        </div>
      `;
    }

    const homeTeam = teamCache.get(fixture.team_h)?.shortName || "Home";
    const awayTeam = teamCache.get(fixture.team_a)?.shortName || "Away";
    const maxRows = Math.max(home.length, away.length);

    let rows = "";
    for (let i = 0; i < maxRows; i++) {
      rows += `
        <tr>
          <td><div class="bps-cell">${renderBpsCell(home[i])}</div></td>
          <td><div class="bps-cell">${renderBpsCell(away[i])}</div></td>
        </tr>
      `;
    }

    return `
      <div class="player-modal-bps-table">
        ${title}
        <div class="bps-table-wrapper">
          <table class="bps-table">
            <thead>
              <tr>
                <th>${homeTeam}</th>
                <th>${awayTeam}</th>
              </tr>
            </thead>
            <tbody>
              ${rows}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  async function showPlayerModal(playerId: number) {
    const gw = parseInt(gwFilterSelect.value) || latestGW;

    // Make sure the live caches are populated for this GW
    await ensureLiveCaches(gw);

    const player = playerCache.get(playerId);
    const liveStats = livePointsCache.get(playerId);

    if (!player) {
      playerModalContent.innerHTML = "<p class='status status--error'>Player not found.</p>";
      playerModal.classList.add("is-open");
      return;
    }

    const teamInfo = teamCache.get(player.team);
    const fixtures =
      Number(gw) === Number(latestGW)
        ? getPlayerFixtures(player.team)
        : [];

    const { started, finished, finishedProvisional } = getTeamGwStatusLocal(player.team, gw);
    const isFinished = finished || finishedProvisional;
    let computed = getPlayerLiveComputedLocal(playerId, player.team, gw);

    if (Number(gw) !== Number(latestGW)) {
      try {
        const historic = await getHistoricPlayerComputed(playerId, gw);
        computed = {
          ...computed,
          minutes: historic.minutes,
          status: historic.status,
          liveTotal: historic.liveTotal
        };
      } catch (e) {
        console.warn(`Failed to load historic player modal summary for player ${playerId} GW${gw}`, e);
      }
    }
    const explainByFixtureId = new Map<number, any[]>();
    const historyStatsByKey = new Map<string, LiveStats>();
    try {
      const summaryRes = await fetch(`/api/fpl/element-summary/${playerId}/?v=${Date.now()}`);
      if (summaryRes.ok) {
        const summary = await summaryRes.json();

        const explainRows = Array.isArray(summary.explain) ? summary.explain : [];
        explainRows.forEach((row: any) => {
          explainByFixtureId.set(Number(row.fixture), Array.isArray(row.stats) ? row.stats : []);
        });

        const historyRows = Array.isArray(summary.history) ? summary.history : [];
        historyRows.forEach((row: any) => {
          const key = makeFixtureKey(Number(row.round), Number(row.opponent_team), !!row.was_home);
          historyStatsByKey.set(key, buildStatsFromHistoryRow(row));
        });
      }
    } catch (e) {
      console.warn("Failed to load element-summary explain/history data", e);
    }

    
    const emptyStats: LiveStats = {
      points: 0, bonus: 0, minutes: 0, bps: 0,
      goals_scored: 0, assists: 0, clean_sheets: 0, goals_conceded: 0,
      own_goals: 0, penalties_saved: 0, penalties_missed: 0,
      yellow_cards: 0, red_cards: 0, saves: 0,
      clearances_blocks_interceptions: 0, recoveries: 0, tackles: 0, defensive_contribution: 0
    };

    // Pre-compute per-fixture DEFCON overrides for DGW teams.
    // For each started fixture, if either team has other finished fixtures in
    // fixturesCache (i.e. they played another game earlier this GW), subtract
    // those prior-fixture stats from the cumulative livePointsCache values so
    // the DEFCON table reflects this specific fixture only.
    const defconOverrides = new Map<number, {
      home?: Map<number, number>;
      away?: Map<number, number>;
    }>();

    for (const fx of fixtures) {
      if (!fx.started) continue;

      const overrides: { home?: Map<number, number>; away?: Map<number, number> } = {};

      for (const sideKey of ['home', 'away'] as const) {
        const teamId = sideKey === 'home' ? fx.team_h : fx.team_a;

        const prevFinished = getPriorFinishedFixturesForTeam(fixturesCache, teamId, fx);

        if (prevFinished.length > 0) {
          overrides[sideKey] = await fetchPerFixtureDefconMap(teamId, prevFinished);
        }
      }

      if (overrides.home || overrides.away) {
        defconOverrides.set(fx.id, overrides);
      }
    }

    const projBonus = projectedBonusCache.get(`${gw}:${playerId}`) || 0;
    let html = `
      <div class="player-modal-header">
        <div class="player-modal-info">
          <h2 class="player-modal-name">${player.name}</h2>
          <div class="player-modal-meta">
            <span class="player-modal-team">${teamInfo?.shortName || '???'}</span>
            <span class="player-modal-pos">${positionLabel(player.position)}</span>
          </div>
        </div>
        <div class="player-modal-points">
          <span class="player-modal-total">${computed.liveTotal}</span>
          <span class="player-modal-pts-label">pts</span>
        </div>
      </div>
    `;

    const historicFixtureBlocks =
      Number(gw) === Number(latestGW)
        ? []
        : Array.from(historyStatsByKey.entries())
            .filter(([key]) => key.startsWith(`${gw}:`))
            .map(([key, stats]) => {
              const [, opponentTeamIdStr, homeAway] = key.split(':');
              return {
                isHistoric: true,
                opponentTeamId: Number(opponentTeamIdStr),
                isHome: homeAway === 'H',
                stats
              };
            });

    const fixtureBlocks =
      Number(gw) === Number(latestGW)
        ? (fixtures.length ? fixtures : [null])
        : historicFixtureBlocks;

    for (const fx of fixtureBlocks as any[]) {
      if (!fx) {
        continue;
      }

      const isHistoric = !!fx.isHistoric;

      const isHome = isHistoric ? !!fx.isHome : fx.team_h === player.team;
      const oppTeamId = isHistoric ? Number(fx.opponentTeamId) : (isHome ? fx.team_a : fx.team_h);
      const oppTeam = teamCache.get(oppTeamId);
      const opponentStr = isHome ? `vs ${oppTeam?.shortName || '???'}` : `@ ${oppTeam?.shortName || '???'}`;

      const started = isHistoric ? true : !!fx.started;
      const finished = isHistoric ? true : !!fx.finished;
      const finishedProvisional = isHistoric ? false : !!fx.finished_provisional;
      const isFinished = finished || finishedProvisional;

      let scoreStr = "";
      if (!isHistoric && started) {
        const homeScore = fx.team_h_score ?? 0;
        const awayScore = fx.team_a_score ?? 0;
        scoreStr = isHome ? `${homeScore} - ${awayScore}` : `${awayScore} - ${homeScore}`;
      }

      const statusText = isHistoric ? "Full Time" : (isFinished ? "Full Time" : (started ? "🔴 Live" : "Not Started"));
      const statusClass = isHistoric ? "status-fin" : (isFinished ? "status-fin" : (started ? "status-live" : "status-ns"));

      const explainStatsRows = isHistoric ? [] : (explainByFixtureId.get(Number(fx.id)) || []);
      const fixtureStats = isHistoric
        ? (fx.stats || emptyStats)
        : (() => {
            const fixtureKey = makeFixtureKey(Number(fx.event), Number(oppTeamId), isHome);
            const historyStats = historyStatsByKey.get(fixtureKey);
            return historyStats
              ? historyStats
              : (explainStatsRows.length ? buildStatsFromExplain(explainStatsRows) : emptyStats);
          })();

      const fixtureProjBonus = isHistoric ? 0 : getFixtureProjectedBonus(fx, playerId);

      const breakdown = buildBreakdownRows(
        fixtureStats,
        player.position,
        isFinished,
        explainStatsRows.length ? 0 : fixtureProjBonus
      );

      html += `
        <div class="player-modal-match">
          <span class="player-modal-status ${statusClass}">${statusText}</span>
          ${scoreStr ? `<span class="player-modal-score">${scoreStr}</span>` : ''}
          <span class="player-modal-opp">${opponentStr}</span>
        </div>

        <div class="player-modal-breakdown">
          <h3 class="player-modal-section-title">Points Breakdown</h3>
          <div class="breakdown-list">
      `;

      for (const item of breakdown) {
        if (!item.show) continue;

        let pointsClass = item.points > 0 ? 'points-positive' : (item.points < 0 ? 'points-negative' : '');
        let pointsDisplay: string = item.points > 0 ? `+${item.points}` : String(item.points);
        let valueClass = '';

        if (item.isProgress) {
          const achieved = item.points > 0;
          pointsClass = achieved ? 'points-positive' : 'points-pending';
          valueClass = achieved ? 'value-achieved' : 'value-progress';
          if (!achieved) {
            pointsDisplay = '—';
          }
        }

        html += `
          <div class="breakdown-row ${item.isProgress ? 'breakdown-row--defcon' : ''}">
            <span class="breakdown-label">${item.label}</span>
            <span class="breakdown-value ${valueClass}">${item.value}</span>
            <span class="breakdown-points ${pointsClass}">${pointsDisplay}</span>
          </div>
        `;
      }

      if (!isHistoric && !isFinished && !explainStatsRows.length && fixtureProjBonus > 0) {
        html += `
          <div class="breakdown-row breakdown-row--projected">
            <span class="breakdown-label">Proj. Bonus</span>
            <span class="breakdown-value">—</span>
            <span class="breakdown-points points-projected">+${fixtureProjBonus}</span>
          </div>
        `;
      }

      html += `
          </div>
        </div>

        ${isHistoric ? '' : renderFixtureBpsTable(fx)}
        ${isHistoric ? '' : (() => {
          const ov = defconOverrides.get(fx.id);
          return renderFixtureDefconTable(fx, ov?.home, ov?.away);
        })()}
      `;
    } 
    playerModalContent.innerHTML = html;
    const playerNameEl = playerModalContent.querySelector('.player-modal-name');
    if (playerNameEl && gwPointsModal) {
      makePlayerNameClickable(playerNameEl, playerId, player.name, gwPointsModal, teamCache);
    }
    playerModal.classList.add("is-open");
  }


  function getGoalPoints(position: number, goals: number): number {
    if (goals === 0) return 0;
    if (position === 1 || position === 2) return goals * 6;
    if (position === 3) return goals * 5;
    return goals * 4;
  }

  function getCleanSheetPoints(position: number, cleanSheets: number): number {
    if (cleanSheets === 0) return 0;
    if (position === 1 || position === 2) return cleanSheets * 4;
    if (position === 3) return cleanSheets * 1;
    return 0;
  }

  async function showSquadModal(entryId: number, managerName: string, teamName: string, chipPlayed: string, livePoints: number) {
    const gw = parseInt(gwFilterSelect.value) || latestGW;

    squadModalContent.innerHTML = `<p class="text-muted">Loading squad...</p>`;
    squadModal.classList.add("is-open");

    try {
      // Make sure the live caches are populated for this GW
      await ensureLiveCaches(gw);

      const cacheKey = `${entryId}:${gw}`;
      let picksData =
        squadPicksCache.get(cacheKey) || managerDataCache.get(cacheKey)?.picksData;

      if (!picksData) {
        const v = Date.now();
        const picksRes = await fetch(`/api/fpl/entry/${entryId}/event/${gw}/picks?v=${v}`, { cache: "no-store" });

        if (!picksRes.ok) throw new Error("Failed to fetch picks");

        picksData = await picksRes.json();
        squadPicksCache.set(cacheKey, picksData);
      }
      const rawPicks = Array.isArray(picksData.picks) ? picksData.picks : [];

      const rawAutoSubs = Array.isArray((picksData as any).automatic_subs)
        ? (picksData as any).automatic_subs
        : [];

      const subInIds = new Set<number>(
        rawAutoSubs.map((s: any) => Number(s.element_in)).filter(Boolean)
      );
      const subOutIds = new Set<number>(
        rawAutoSubs.map((s: any) => Number(s.element_out)).filter(Boolean)
      );

      const chipCode = chipPlayed || "None";

      const picks = await Promise.all(rawPicks.map(async (p: any) => {
        const player = playerCache.get(p.element) || { name: "Unknown", position: 4, team: 0 };
        const teamId = Number(player.team) || 0;
        const teamInfo = teamCache.get(teamId) || { shortName: "???" as string };

        let minutes = 0;
        let status = "NS";
        let liveTotal = 0;

        if (Number(gw) === Number(latestGW)) {
          const computed = getPlayerLiveComputedLocal(p.element, teamId, gw);
          minutes = computed.minutes;
          status = computed.status;
          liveTotal = computed.liveTotal;
        } else {
          try {
          const historic = await getHistoricPlayerComputed(Number(p.element), gw);
            minutes = historic.minutes;
            status = "Fin";
            liveTotal = historic.liveTotal;
          } catch (e) {
            console.warn(`Failed to load historic squad points for player ${p.element} GW${gw}`, e);
          }
        }

        return {
          playerId: Number(p.element),
          position: Number(p.position),
          is_captain: !!(p.is_captain ?? p.iscaptain) || Number(p.multiplier) >= 2,
          is_vice_captain: !!(p.is_vice_captain ?? p.isvicecaptain),
          web_name: player.name || "Unknown",
          teamShort: teamInfo.shortName,
          teamId,
          playingPosition: positionLabel(player.position),
          chanceOfPlayingThisRound: player.chanceOfPlayingThisRound ?? null,
          minutes,
          status,
          liveTotal
        };
      }));
      const computedTeam = applyAutoSubsAndMultipliers(picks, chipCode);
 
      const finalTeam = computedTeam.map(p => ({
        ...p,
        autoSubStatus: subOutIds.has(p.playerId) ? "OUT" : subInIds.has(p.playerId) ? "IN" : null
      }));


      const sorted = [...finalTeam].sort((a, b) => a.position - b.position);
      const pickStarters = sorted.slice(0, 11); // original XI from picks order


      let originalStarters: any[] = [];
      let originalBench: any[] = [];

      if (chipCode === "BB") {
        // BB: everyone scores, but display still as XI + bench by original pick positions.
        originalStarters = sorted.slice(0, 11);
        originalBench = sorted.slice(11);
      } else {
        // Non-BB: effective XI are exactly the players with multiplier > 0 after autosubs.
        originalStarters = sorted.filter(p => (p.multiplier ?? 0) > 0);
        originalBench = sorted.filter(p => (p.multiplier ?? 0) === 0);

        // Safety fallback (shouldn't happen): keep UI stable if upstream logic ever miscounts.
        if (originalStarters.length !== 11) {
          originalStarters = sorted.slice(0, 11);
          originalBench = sorted.slice(11);
        }
      }


      const chipEmoji = chipPlayed === "WC" ? "🃏" :
                        chipPlayed === "BB" ? "🪑" :
                        chipPlayed === "TC" ? "👑" :
                        chipPlayed === "FH" ? "🎯" : "";

      const isFav = favouriteIds.has(entryId);
      let html = `
        <div style="display:flex;align-items:center;gap:var(--space-2);padding-right:40px;">
          <h2 class="modal-title" style="flex:1;min-width:0;">
            ${managerName}
            ${chipPlayed ? `<span class="badge" style="margin-left:8px;">${chipEmoji} ${chipPlayed}</span>` : ""}
            <div class="squad-modal-entryid">ID ${entryId}</div>
          </h2>
          <button type="button" class="fav-toggle-btn ${isFav ? 'fav-toggle-btn--active' : ''}"
            data-entry-id="${entryId}"
            title="${isFav ? 'Remove from favourites' : 'Add to favourites'}">
            ${isFav ? '⭐' : '☆'}
          </button>
        </div>
        <p class="text-muted" style="margin-bottom:var(--space-3);">
          ${teamName} · GW${gw} · <span class="text-success font-bold">${finalTeam.reduce((sum, p) => sum + (p.liveTotal * (p.multiplier || 0)), 0) + computeSpeculativePointsAdjustment(finalTeam, chipCode, fixturesCache)} pts</span>
        </p>

        <div class="squad-modal-section">
          <h3 class="squad-modal-heading">Starting XI</h3>
          <table class="squad-modal-table">
            <thead>
              <tr>
                <th>Player</th>
                <th class="col-team">Team</th>
                <th class="col-pts">Pts</th>
              </tr>
            </thead>
            <tbody>
      `;

      const isConfirmedDnp = (x: any) => x.status === "Fin" && x.minutes === 0;

      const renderCapBadges = (player: any, starters: any[]) => {
        const dnp = isConfirmedDnp(player);
        const vcInheritedCaptaincy = player.is_vice_captain && (player.multiplier ?? 0) > 1;

        let html = "";

        // Original chosen captain badge (crossed out if DNP),
        // but suppress it on the acting-captain row to avoid "C C".
        if (player.is_captain && !vcInheritedCaptaincy) {
          html += `<span class="cap-badge cap-c${dnp ? " cap-x" : ""}">C</span>`;
        }

        // Vice-captain badge (crossed out if DNP, and crossed out if VC inherited captaincy)
        if (player.is_vice_captain) {
          html += `<span class="cap-badge cap-v${(dnp || vcInheritedCaptaincy) ? " cap-x" : ""}">V</span>`;
          if (vcInheritedCaptaincy) {
            html += `<span class="cap-badge cap-c">C</span>`;
          }
        }

        // Add DNP badge for C/V players only (uses your existing status-dnp styling)
        if (dnp && (player.is_captain || player.is_vice_captain) && !player.autoSubStatus) {
          html += `<span class="status-badge status-dnp">DNP</span>`;
        }

        return html;
      };



      for (const p of originalStarters) {
        const capLabel = renderCapBadges(p, originalStarters);
        const isSubbedOut = p.autoSubStatus === 'OUT';
        const isNotStarted = p.status === "NS";
        const isLive = p.status === "Live";
        const isFinished = p.status === "Fin";
        const effMult = p.multiplier ?? 0;
        const displayPts = (isSubbedOut || effMult === 0) ? 0 : Math.round(p.liveTotal * effMult);
        const ptsText = effMult > 1 ? `${p.liveTotal}×${effMult}` : String(displayPts);

        // Treat as autosubbed-in if explicitly flagged OR promoted from bench into effective XI
        const isAutoSubIn =
          p.autoSubStatus === "IN" ||
          (Number(p.position) > 11 && effMult > 0);

        let rowClass = "";
        let statusBadge = "";

        if (isSubbedOut) {
          rowClass = "sub-off-row";
          statusBadge = `<span class="status-badge status-dnp">DNP</span>`;
        } else if (isAutoSubIn) {
          statusBadge = `<span class="status-badge status-on">ON</span>`;
        } else if (isNotStarted) {
          rowClass = "not-started-row";
        } else if (isLive) {
          rowClass = "match-live-row";
        } else if (isFinished) {
          rowClass = "match-finished-row";
        }

        html += `
          <tr class="${rowClass}">
            <td class="player-cell">
              <span class="player-pos">${p.playingPosition}</span>
              <button type="button" class="player-name-btn ${isSubbedOut ? 'player-dnp' : ''}" data-player-id="${p.playerId}">${p.web_name}</button>
              ${capLabel}
              ${statusBadge}
            </td>
            <td class="col-team">${p.teamShort}</td>
            <td class="col-pts ${isSubbedOut ? 'text-muted' : ''}">${ptsText}</td>
          </tr>
        `;
      }

      html += `
            </tbody>
          </table>
        </div>

        <div class="squad-modal-section">
          <h3 class="squad-modal-heading">Bench</h3>
          <table class="squad-modal-table bench-table">
            <tbody>
      `;

      for (const p of originalBench) {
        const isSubbedIn = p.autoSubStatus === 'IN';
        const isDnp = p.minutes === 0 && p.status === "Fin";

        if (isSubbedIn) continue;

        let rowClass = "";
  
        if (chipCode === "BB") {
          // BB active: treat bench like starters
          if (p.status === "NS") rowClass = "not-started-row";
          else if (p.status === "Live") rowClass = "match-live-row";
          else if (p.status === "Fin") rowClass = "match-finished-row";
        } else {
          // BB not active: standard bench behavior
          rowClass = isDnp ? "dnp-row" : "bench-inactive";
          if (!isDnp) {
            if (p.status === "NS") rowClass += " not-started-row";
            else if (p.status === "Live") rowClass += " match-live-row";
            else if (p.status === "Fin") rowClass += " match-finished-row";
          }
        } 

        let statusBadge = "";
        if (isDnp) statusBadge = `<span class="status-badge status-dnp">DNP</span>`;

        html += `
          <tr class="${rowClass}">
            <td class="player-cell">
              <span class="player-pos">${p.playingPosition}</span>
              <button type="button" class="player-name-btn" data-player-id="${p.playerId}">${p.web_name}</button>
                ${renderCapBadges(p, originalStarters)}
                ${statusBadge}
            </td>
            <td class="col-team">${p.teamShort}</td>
            <td class="col-pts">${
              (p.multiplier || 0) === 0
                ? `<span class="text-muted">${Math.round(p.liveTotal)}</span>`
                : ((p.multiplier || 1) > 1
                    ? `${p.liveTotal}×${p.multiplier}`
                    : `${Math.round(p.liveTotal * (p.multiplier || 1))}`)
            }</td>
          </tr>
        `;
      }

      html += `
            </tbody>
          </table>
        </div>
      `;

      squadModalContent.innerHTML = html;

      const favBtn = squadModalContent.querySelector('.fav-toggle-btn');
      if (favBtn) {
        favBtn.addEventListener('click', () => {
          const id = parseInt((favBtn as HTMLElement).dataset.entryId || '0');
          if (!id) return;
          toggleFavourite(id);
          const nowFav = favouriteIds.has(id);
          favBtn.textContent = nowFav ? '⭐' : '☆';
          favBtn.classList.toggle('fav-toggle-btn--active', nowFav);
          (favBtn as HTMLElement).title = nowFav ? 'Remove from favourites' : 'Add to favourites';
        });
      }

      squadModalContent.querySelectorAll('.player-name-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
          const button = e.target as HTMLElement;
          const playerId = parseInt(button.dataset.playerId || '0');
          if (playerId) showPlayerModal(playerId);
        });
      });

    } catch (error) {
      console.error("Error loading squad:", error);
      squadModalContent.innerHTML = "<p class='status status--error'>Error loading squad data.</p>";
    }
  } 

  function populateManagerFilter() {
    const selected = String(managerFilterSelect.value ?? "");

    managerFilterSelect.innerHTML = '<option value="">All</option>';

    const sortedManagers = [...liveData].sort((a, b) =>
      a.managerName.localeCompare(b.managerName)
    );

    for (const manager of sortedManagers) {
      const option = document.createElement('option');
      option.value = String(manager.entryId);
      option.textContent = manager.managerName;
      managerFilterSelect.appendChild(option);
    }

    managerFilterSelect.value = selected;
  }

  function populateCompareManager() {
    // Preserve current selection (string)
    const selected = String(compareManagerSelect.value ?? "");

    compareManagerSelect.innerHTML = '<option value="">Leader</option>';

    const sortedManagers = [...liveData].sort((a, b) =>
      a.managerName.localeCompare(b.managerName)
    );

    for (const manager of sortedManagers) {
      const option = document.createElement('option');
      option.value = String(manager.entryId);          // force string match
      option.textContent = manager.managerName;
      compareManagerSelect.appendChild(option);
    }

    // Restore selection if it exists; otherwise fall back to Leader FORCE REDEPLOY
    compareManagerSelect.value = selected;
  }

  function makeLiveTable(managers: any[], compareToId = "") {
    const base = [...managers];

    // Determine compare target from ALL managers (not just filtered subset)
    // so that comparing to a non-favourite manager still works correctly
    const allManagers = liveData;
    const leader = [...allManagers].sort((a, b) => b.totalPoints - a.totalPoints)[0];
    const compareManager = compareToId
      ? allManagers.find(m => m.entryId.toString() === compareToId)
      : leader;

    // Compute numeric diff (used for display + sorting)
    base.forEach(m => {
      m.diff = m.totalPoints - (compareManager?.totalPoints || 0);
    });

    // Sort AFTER diff exists
    const sorted = sortLiveRows(base);
    
    let html = `
      <div class="table-container">
        <div class="table-scroll">
          <table class="data-table live-table">
            <thead>
              <tr>
                <th class="rank-col">#</th>
                <th>Manager</th>
                <th class="gw-col sortable-col ${liveSortKey === "livePointsBeforeHits" ? "is-sorted" : ""}" data-sort="livePointsBeforeHits">GW</th>
                <th class="hit-col sortable-col ${liveSortKey === "transferCost" ? "is-sorted" : ""}" data-sort="transferCost">Hit</th>
                <th class="ltp-col sortable-col ${liveSortKey === "ltp" ? "is-sorted" : ""}" data-sort="ltp">LtP</th>
                <th class="total-col sortable-col ${liveSortKey === "totalPoints" ? "is-sorted" : ""}" data-sort="totalPoints">Total</th>
                <th class="diff-col sortable-col ${liveSortKey === "diff" ? "is-sorted" : ""}" data-sort="diff">Diff</th>
              </tr>
            </thead>
            <tbody>
    `;

    let rank = 1;
    for (const m of sorted) {
      const diffOverall = m.diff;
      const diffText = diffOverall > 0 ? `+${diffOverall}` : diffOverall === 0 ? "—" : `${diffOverall}`;

      const isMe = ownEntryId !== null && m.entryId === ownEntryId;
      const rowClass = isMe ? 'row-highlight' : '';
      const hitClass = m.transferCost > 0 ? 'hit-highlight' : '';

      const isFav = favouriteIds.has(m.entryId);
      html += `
        <tr class="${rowClass}">
          <td class="rank-col">
            <button type="button"
              class="rank-fav-btn${isFav ? ' rank-fav-btn--active' : ''}"
              data-entry-id="${m.entryId}"
              title="Click to toggle favourite"
              aria-label="Toggle favourite for ${m.managerName}"
              aria-pressed="${isFav}"
            >${rank}</button>
          </td>
          <td class="manager-col">
            <button type="button" class="manager-btn" 
              data-entry-id="${m.entryId}"
              data-manager-name="${m.managerName}"
              data-team-name="${m.teamName}"
              data-chip="${m.chipPlayed}"
              data-live-points="${m.livePoints}"
            >${m.managerName}</button>
            ${m.chipPlayed ? `<span class="badge" style="margin-left:4px;font-size:10px;padding:1px 4px;">${m.chipPlayed}</span>` : ""}
            ${favouriteIds.has(m.entryId) ? `<span class="fav-star" title="Favourite">⭐</span>` : ""}
          </td>
          <td class="gw-col">${m.livePointsBeforeHits}</td>
          <td class="hit-col ${hitClass}">${m.transferCost}</td>
          <td class="ltp-col">${m.ltp ?? 0}</td>
          <td class="total-col">${m.totalPoints.toLocaleString()}</td>
          <td class="diff-col">${diffText}</td>
        </tr>
      `;
      rank++;
    }

    html += `
            </tbody>
          </table>
        </div>
      </div>
    `;
    return html;
  }

  function makeCaptainVcTable(data: any[]): string {
    if (!data || data.length === 0) return "<p class='status status--error'>No data available.</p>";

    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    const captainCounts = new Map<number, number>();
    const viceCounts = new Map<number, number>();

    for (const manager of data) {
      if (manager.captainId) {
        captainCounts.set(manager.captainId, (captainCounts.get(manager.captainId) ?? 0) + 1);
      }
      if (manager.vcId) {
        viceCounts.set(manager.vcId, (viceCounts.get(manager.vcId) ?? 0) + 1);
      }
    }

    function sortRows(
      idKey: "captainId" | "vcId",
      nameKey: "captainName" | "vcName",
      counts: Map<number, number>,
      sort: CaptainSort,
    ) {
      return [...data].sort((a, b) => {
        if (sort === "manager") return a.managerName.localeCompare(b.managerName);

        if (!a[idKey] && b[idKey]) return 1;
        if (a[idKey] && !b[idKey]) return -1;

        const difference = (counts.get(a[idKey]) ?? 0) - (counts.get(b[idKey]) ?? 0);
        if (difference) return sort === "desc" ? -difference : difference;

        return (a[nameKey] || "").localeCompare(b[nameKey] || "")
          || a.managerName.localeCompare(b.managerName);
      });
    }

    const captainRows = sortRows("captainId", "captainName", captainCounts, captainSort).map(m => {
      const manager = esc(m.managerName);
      const captain = esc(m.captainName || '—');
      const tcBadge = m.isTripleCaptain
        ? ` <span class="badge" style="margin-left:6px;font-size:10px;padding:1px 5px;vertical-align:middle;">TC</span>`
        : '';
      return `
      <tr>
        <td title="${manager}">${manager}</td>
        <td title="${captain}">${captain}${m.captainId ? ` (${captainCounts.get(m.captainId)})` : ''}${tcBadge}</td>
      </tr>
    `;
    }).join('');

    const vcRows = sortRows("vcId", "vcName", viceCounts, viceSort).map(m => {
      const manager = esc(m.managerName);
      const vc = esc(m.vcName || '—');
      return `
      <tr>
        <td title="${manager}">${manager}</td>
        <td title="${vc}">${vc}${m.vcId ? ` (${viceCounts.get(m.vcId)})` : ''}</td>
      </tr>
    `;
    }).join('');

        const buttonStyle = "background:none;border:0;color:inherit;font:inherit;font-size:14px;font-weight:600;cursor:pointer;padding:0;text-align:inherit;";
    const arrow = (sort: CaptainSort) => sort === "desc" ? " ▼" : sort === "asc" ? " ▲" : " ↕";
    const playerAriaSort = (sort: CaptainSort) => sort === "desc" ? "descending" : sort === "asc" ? "ascending" : "none";

    return `
      <div class="cap-section">
        <h3 class="cap-section-heading">👑 Captains</h3>
        <div class="table-container">
          <table class="data-table split-cap-table">
            <thead>
              <tr>
                <th aria-sort="${captainSort === "manager" ? "ascending" : "none"}"><button type="button" data-cap-sort="captain-manager" style="${buttonStyle}">Manager ↕</button></th>
                <th aria-sort="${playerAriaSort(captainSort)}"><button type="button" data-cap-sort="captain-player" style="${buttonStyle}">Captain${arrow(captainSort)}</button></th>
              </tr>
            </thead>
            <tbody>${captainRows}</tbody>
          </table>
        </div>
      </div>

      <div class="cap-section">
        <h3 class="cap-section-heading">🔵 Vice-Captains</h3>
        <div class="table-container">
          <table class="data-table split-cap-table">
            <thead>
              <tr>
                <th aria-sort="${viceSort === "manager" ? "ascending" : "none"}"><button type="button" data-cap-sort="vice-manager" style="${buttonStyle}">Manager ↕</button></th>
                <th aria-sort="${playerAriaSort(viceSort)}"><button type="button" data-cap-sort="vice-player" style="${buttonStyle}">Vice-Captain${arrow(viceSort)}</button></th>
              </tr>
            </thead>
            <tbody>${vcRows}</tbody>
          </table>
        </div>
      </div>
    `;
  }

  function attachManagerButtons() {
    document.querySelectorAll('.manager-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const button = (e.target as HTMLElement).closest('.manager-btn') as HTMLElement;
        const entryId = parseInt(button.dataset.entryId || '0');
        const managerName = button.dataset.managerName || '';
        const teamName = button.dataset.teamName || '';
        const chipPlayed = button.dataset.chip || '';
        const livePoints = parseInt(button.dataset.livePoints || '0');
        showSquadModal(entryId, managerName, teamName, chipPlayed, livePoints);
      });
    });
  }

  function attachRankFavButtons() {
    document.querySelectorAll('.rank-fav-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const button = e.currentTarget as HTMLElement;
        const entryId = parseInt(button.dataset.entryId || '0');
        if (entryId) toggleFavourite(entryId);
      });
    });
  }

  async function loadLive(ids: number[], gw: number, opts?: { force?: boolean; background?: boolean }) {
    if (ids.length === 0) {
      out.innerHTML = "<p class='status status--error'>No manager IDs found. <a href='/managers'>Add managers here</a>.</p>";
      return;
    }

    if (!gw) {
      out.innerHTML = "<p class='status status--warning'>Please select a gameweek.</p>";
      return;
    }

    const force = !!opts?.force;
    const background = !!opts?.background;

    // Throttle background refreshes (e.g., fast tab switching / multiple events)
    if (background) {
      const now = Date.now();
      if (now - lastBackgroundRefreshAt < LIVE_REFRESH_THROTTLE_MS) {
        return;
      }
      lastBackgroundRefreshAt = now;
    }

    const loadToken = ++currentLoadToken;

    // Only show "loading" UI when this is a foreground load
    if (!background) {
      refreshBtn.disabled = true;
      loadingStatus.textContent = `Fetching latest data...`;
      out.innerHTML = "";
      liveData = [];
    } else {
      loadingStatus.textContent = `Refreshing in background...`;
    }

    fixturesCache = [];
    livePointsCache.clear();
    projectedBonusCache.clear();
    teamStatusCache.clear();
    perFixtureDefconCache.clear();
    const cacheBuster = force ? Date.now().toString() : undefined;

    try {
      await Promise.all([
        fetchFixtures({
          gw,
          fixturesCache,
          projectedBonusCache,
          teamStatusCache,
          includeFinishedProvisional: true,
          cacheBuster
        }),
        fetchLiveGW({
          gw,
          livePointsCache,
          includeExtendedStats: true,
          cacheBuster
        })
      ]);
    } catch (e) {
      console.error('Error fetching fixtures/live data:', e);
      if (!background) {
        loadingStatus.innerHTML = `<span class='status status--error'>Error loading fixtures/live data</span>`;
        refreshBtn.disabled = false;
      } else {
        loadingStatus.innerHTML = `<span class='status status--error'>Background refresh failed</span>`;
      }
      return;
    }

    if (loadToken !== currentLoadToken) return;

    const managerDataResults = await mapWithConcurrency(
      ids,
      DEFAULT_FETCH_CONCURRENCY,
      async (id) => await fetchManagerLive(id, gw, cacheBuster),
      (completed, total) => {
        if (!background) {
          loadingStatus.textContent = `Fetching ${completed}/${total}...`;
        }
      }
    );

    if (loadToken !== currentLoadToken) return;

    liveData = managerDataResults.filter((data): data is NonNullable<typeof data> => data !== null);

    if (liveData.length > 0) {
      renderLiveFromState();
    }

    // Save snapshot after a successful load
    saveLiveSnapshot({
      ts: Date.now(),
      gw,
      compareToId: compareManagerSelect.value,
      liveSortKey: "livePointsBeforeHits",
      liveSortDir: "desc",
      managerIds: [...ids],
      data: liveData,
      latestGW
    });

    loadingStatus.innerHTML = `<span class='text-success font-bold'>✅ Loaded ${liveData.length} managers</span>`;
    lastUpdatedEl.textContent = `Updated: ${new Date().toLocaleTimeString()}`;
    if (!background) refreshBtn.disabled = false;
  }

  async function init() {
    loadingStatus.textContent = "Loading player data...";
    await fetchBootstrapData();

    const { authenticated, managerIds: ids, favouriteManagerIds: favIds } = await loadManagerIdsFromSupabase();
    if (!authenticated) return;

    managerIds = ids;
    favouriteIds = new Set(favIds.map(Number));
    updateManagerCountButton();

    if (managerIds.length === 0) {
      out.innerHTML = "<p class='status status--error'>No manager IDs configured. <a href='/managers'>Add managers here</a>.</p>";
      return;
    }

    const gw = parseInt(gwFilterSelect.value) || latestGW;

    // 1) Try restore snapshot for instant render (per GW)
    const snap = loadLiveSnapshot(gw);
    if (isSnapshotUsable(snap, gw, managerIds)) {
      liveData = snap!.data;
      latestGW = snap!.latestGW || latestGW;

      // Restore UI state
      if (typeof snap!.compareToId === 'string') {
        compareManagerSelect.value = String(snap!.compareToId ?? "");
      }

      // Always default to GW desc when rendering from cache
      forceDefaultLiveSort();

      renderLiveFromState();

      lastUpdatedEl.textContent = `Updated: ${new Date(snap!.ts).toLocaleTimeString()}`;

      // Cached-until-refresh: never auto-refresh
      loadingStatus.innerHTML = `<span class='text-success font-bold'>✅ Loaded ${liveData.length} managers (cached)</span>`;
      return;

    }

    // No snapshot (or unusable) -> normal foreground load
    loadLive(managerIds, gw, { force: false, background: false });
  }

  // ==============================
  // UI event wiring (GW / Compare / Refresh)
  // ==============================
  gwFilterSelect.addEventListener('change', async () => {
    const gw = parseInt(gwFilterSelect.value);
    if (gw && gw >= 1 && gw <= 38) {
      const snap = loadLiveSnapshot(gw);


      if (isSnapshotUsable(snap, gw, managerIds)) {
        liveData = snap!.data;
        latestGW = snap!.latestGW || latestGW;

        if (typeof snap!.compareToId === 'string') {
          compareManagerSelect.value = String(snap!.compareToId ?? "");
        }
        
        // Always default to GW desc when rendering from cache
        forceDefaultLiveSort();

        renderLiveFromState();
        lastUpdatedEl.textContent = `Updated: ${new Date(snap!.ts).toLocaleTimeString()}`;

        // Cached-until-refresh: never auto-refresh
        loadingStatus.innerHTML = `<span class='text-success font-bold'>✅ Loaded ${liveData.length} managers (cached)</span>`;
        return;

      }

      loadLive(managerIds, gw, { force: false, background: false });
    }
  });

  compareManagerSelect.addEventListener('change', () => {
    renderLiveFromState();
  });

  managerFilterSelect.addEventListener('change', () => {
    renderLiveFromState();
  });
    
  managerCountEl.addEventListener('click', () => {
    showFavouritesOnly = !showFavouritesOnly;
    updateManagerCountButton();
    renderLiveFromState();
  });

  refreshBtn.addEventListener('click', async () => {
    // Requirement: after forced refresh, default sort must be GW desc
    forceDefaultLiveSort();

    managerDataCache.clear();
    squadPicksCache.clear();
    // Clear ALL per-GW snapshots
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k && k.startsWith(LIVE_SNAPSHOT_KEY_PREFIX)) {
        localStorage.removeItem(k);
      }
    }

    const { managerIds: ids, favouriteManagerIds: favIds } = await loadManagerIdsFromSupabase();
    managerIds = ids;
    favouriteIds = new Set(favIds.map(Number));
    updateManagerCountButton();

    const gw = parseInt(gwFilterSelect.value) || latestGW;
    loadLive(managerIds, gw, { force: true, background: false });
  });

  init();
