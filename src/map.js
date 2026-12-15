/**
 * Azgaar Fantasy Map Generator (FMG) → OnlyWorlds element mapping.
 *
 * FMG's .map / JSON export is one big object: { info, settings, pack, notes, ... }.
 * The world lives in `pack`: parallel arrays (cultures, burgs, states, provinces,
 * religions) plus keyed collections (rivers, markers), and a flat `notes` list.
 *
 * Index/sentinel mechanics (the correctness core):
 *   - cultures / burgs / states / provinces / religions: ARRAY INDEX == id, and
 *     element 0 is a SENTINEL (Wildlands / empty burg / Neutrals / no province /
 *     "No religion"). The sentinel never becomes an element, and any reference to
 *     id 0 means "unassigned" → we omit the link.
 *   - rivers / markers: unordered — key off `.i`, never array position.
 *   - anything with `removed: true` is filtered out.
 *   - burg.port is 0 (not a port) or a water-feature id (a port) — NOT a boolean.
 *   - only markers WITH a note become elements. An older export pairs a marker with
 *     the top-level `notes` list by id convention (note.id === "marker" + marker.i);
 *     a newer export (seen on FMG 1.158.0) has no `notes` list and keeps `name` and
 *     `note` on the marker.
 *
 * Every element carries x_azgaar_id + x_azgaar_type provenance. Unmapped Azgaar
 * data rides x_azgaar_* extensions — nothing destroyed. Cross-references
 * (province→state, burg→province, diplomacy pairs) resolve WITHIN the batch to
 * the minted OW UUIDs.
 */

import { uuidv7 } from "./ids.js";

/** Very small HTML → text: tags out, entities decoded, whitespace collapsed. */
export function htmlToText(html) {
  if (!html) return "";
  return String(html)
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Diplomacy statuses FMG stores in state.diplomacy[]. We only promote the
 * strong, directed-or-mutual ties into Relation elements; the rest are the
 * default neutral fabric and would drown the world in noise.
 */
const STRONG_DIPLOMACY = new Set(["Ally", "Enemy", "Rival", "Vassal", "Suzerain"]);

/**
 * Emblem image URL via armoria-api (Azgaar's own hosted heraldry renderer,
 * github.com/Azgaar/armoria-api) for a coa spec — probed live 2026-07-14:
 * accepts the exact `coa` object FMG exports carry. Only used behind the
 * --heraldry opt-in, and only for states, out of politeness to a free API.
 */
function armoriaUrl(coa) {
  if (!coa || typeof coa !== "object") return null;
  return `https://armoria.herokuapp.com/png/300/?coa=${encodeURIComponent(JSON.stringify(coa))}`;
}

/** `pack.events` (FMG 1.159.0 and later) as a list of entries, whatever the export held there. */
export function eventsOf(pack) {
  const list = pack && Array.isArray(pack.events) ? pack.events : [];
  return list.filter((e) => e && typeof e === "object");
}

/** The year of an FMG event date (`120`, `-40`, `120-03-14T10:00`), or null when it has none. */
export function yearOf(date) {
  if (typeof date === "number") return Number.isInteger(date) ? date : null;
  const m = typeof date === "string" ? /^(-?\d+)(?:-|T|$)/.exec(date.trim()) : null;
  return m ? Number(m[1]) : null;
}

/** Burg subtype thresholds by real (scaled) population, in people. Documented in README. */
const CITY_MIN = 20000; // >= this → City
const TOWN_MIN = 5000; //  >= this → Town, below → Village

/** Scale FMG's stored burg population to a real headcount. */
function realPopulation(burg, settings) {
  const rate = Number(settings?.populationRate) || 0;
  const urbanization = Number(settings?.urbanization) || 0;
  const raw = Number(burg?.population) || 0;
  if (!rate || !urbanization) return null; // can't scale — caller keeps raw only
  return Math.round(raw * rate * urbanization);
}

/**
 * Convert a parsed FMG export object into [{ type, element }] pairs with
 * intra-batch links resolved. `opts.mintId` overridable for deterministic tests.
 */
export function mapAzgaar(map, opts = {}) {
  const mint = opts.mintId ?? uuidv7;
  const info = map.info ?? {};
  const settings = map.settings ?? {};
  const pack = map.pack ?? {};

  const cultures = pack.cultures ?? [];
  const burgs = pack.burgs ?? [];
  const states = pack.states ?? [];
  const provinces = pack.provinces ?? [];
  const religions = pack.religions ?? [];
  const rivers = pack.rivers ?? [];
  const markers = pack.markers ?? [];
  const notes = map.notes ?? [];

  // --- id registries. key "<kind>:<id>" -> minted uuid -----------------------
  const idOf = new Map();
  const key = (kind, id) => `${kind}:${id}`;
  const mintFor = (kind, id) => {
    const k = key(kind, id);
    if (!idOf.has(k)) idOf.set(k, mint());
    return idOf.get(k);
  };
  const ref = (kind, id) => {
    // id 0 in an indexed array is the sentinel == "unassigned"
    if (id === null || id === undefined || id === 0) return null;
    return idOf.get(key(kind, id)) ?? null;
  };

  const alive = (e) => e && e.removed !== true;
  // Indexed arrays: skip element 0 (sentinel) and any removed.
  const indexed = (arr) => arr.filter((e, i) => i !== 0 && alive(e));
  // Keyed collections: skip the .i === 0 slot FMG reserves, and removed.
  const keyed = (arr) => arr.filter((e) => e && e.i !== 0 && alive(e));

  const keptCultures = indexed(cultures);
  const keptBurgs = indexed(burgs);
  const keptStates = indexed(states);
  const keptProvinces = indexed(provinces);
  const keptReligions = indexed(religions);
  const keptRivers = keyed(rivers);
  // Notes keyed by their string id for marker pairing.
  const noteById = new Map(notes.map((n) => [String(n.id), n]));
  // A marker's note: an older export keeps it in the top-level `notes` list, paired by id
  // ("marker" + marker.i, with `name` and `legend`); a newer one has no such list and keeps
  // `name` and `note` on the marker itself.
  const noteOf = (m) => {
    const paired = noteById.get(`marker${m.i}`);
    if (paired) return { name: paired.name, legend: paired.legend };
    if (typeof m.note === "string" && m.note !== "") return { name: m.name, legend: m.note };
    return null;
  };
  // Markers have no reserved slot: their ids start at 0, and marker 0 is a marker like any other.
  const keptMarkers = markers.filter((m) => m && alive(m) && noteOf(m) !== null);

  // --- pass 1: mint ids so cross-references resolve --------------------------
  for (const c of keptCultures) mintFor("culture", c.i);
  for (const b of keptBurgs) mintFor("burg", b.i);
  for (const s of keptStates) mintFor("state", s.i);
  for (const p of keptProvinces) mintFor("province", p.i);
  for (const r of keptReligions) mintFor("religion", r.i);
  for (const r of keptRivers) mintFor("river", r.i);
  for (const m of keptMarkers) mintFor("marker", m.i);

  const out = [];
  // `__made` names the kind of a made name (src/made.js); it is lifted off the element and kept beside it.
  const push = (type, { __made, ...element }) =>
    out.push(__made ? { type, element: strip(element), made: __made } : { type, element: strip(element) });

  // --- import-record Construct (one) ----------------------------------------
  const mapName = info.mapName || "Azgaar Map";
  push("construct", {
    id: mint(),
    name: `${mapName} (Azgaar import)`,
    __made: info.mapName ? "import-record" : "import-record-unnamed",
    description: [
      `Import record for the Azgaar Fantasy Map Generator export "${mapName}".`,
      info.seed ? `Seed: ${info.seed}.` : null,
      info.version ? `FMG version: ${info.version}.` : null,
      info.exportedAt ? `Exported: ${info.exportedAt}.` : null,
    ]
      .filter(Boolean)
      .join(" "),
    supertype: "Import",
    subtype: "Azgaar FMG",
    x_azgaar_type: "map",
    x_azgaar_seed: info.seed ?? null,
    x_azgaar_version: info.version ?? null,
  });

  // Pre-pass over diplomacy for the NATIVE Institution links (allies/adversaries).
  // Ally → allies on both sides; Enemy/Rival → adversaries on both sides.
  // Vassalage stays Relation-only (it's neither, and parent_institution would
  // over-claim governance). The Relation elements below carry the full story.
  const alliesOf = new Map();
  const adversariesOf = new Map();
  const addPair = (m, a, b) => {
    if (!m.has(a)) m.set(a, new Set());
    m.get(a).add(b);
  };
  for (const s of keptStates) {
    const dip = s.diplomacy ?? [];
    for (let j = 0; j < dip.length; j++) {
      if (j === s.i || !keptStates.some((st) => st.i === j)) continue;
      if (dip[j] === "Ally") {
        addPair(alliesOf, s.i, j);
        addPair(alliesOf, j, s.i);
      } else if (dip[j] === "Enemy" || dip[j] === "Rival") {
        addPair(adversariesOf, s.i, j);
        addPair(adversariesOf, j, s.i);
      }
    }
  }
  const stateLinks = (m, i) =>
    [...(m.get(i) ?? [])].map((id) => ref("state", id)).filter(Boolean);

  // --- states → Institution -------------------------------------------------
  for (const s of keptStates) {
    const burgCount = keptBurgs.filter((b) => b.state === s.i).length;
    const statsBits = [
      s.area ? `area ${s.area}` : null,
      `${burgCount} burg${burgCount === 1 ? "" : "s"}`,
      s.rural || s.urban ? `population ${Math.round((s.rural || 0) + (s.urban || 0))}` : null,
    ].filter(Boolean);
    const desc = [s.fullName || s.name, statsBits.length ? `(${statsBits.join(", ")})` : null]
      .filter(Boolean)
      .join(" ");
    push("institution", {
      id: ref("state", s.i),
      name: s.name || `State ${s.i}`,
      __made: s.name ? null : "state-unnamed",
      description: desc,
      supertype: s.form || "",
      subtype: s.formName || "",
      allies: stateLinks(alliesOf, s.i),
      adversaries: stateLinks(adversariesOf, s.i),
      x_azgaar_id: s.i,
      x_azgaar_type: "state",
      x_azgaar_full_name: s.fullName ?? null,
      x_azgaar_capital_burg: s.capital || null,
      x_azgaar_culture: s.culture || null,
      // structured heraldry spec (tinctures/division/charges/shield) — data,
      // not an image; a render lane (Armoria code is MIT) can mint emblems later
      x_azgaar_coa: s.coa && typeof s.coa === "object" ? s.coa : null,
      // opt-in (--heraldry): emblem image via Azgaar's own hosted armoria-api,
      // rendered from the state's coa spec. States only — 12-ish requests per
      // world when a viewer loads them, polite to a free community API.
      image_url: opts.heraldry ? armoriaUrl(s.coa) : null,
    });
  }

  // --- state diplomacy → Relation (dedup pairs, strong ties only) -----------
  const seenPairs = new Set();
  for (const s of keptStates) {
    const dip = s.diplomacy ?? [];
    // FMG stores diplomacy as an array indexed by state id: dip[j] is s's stance to state j.
    for (let j = 0; j < dip.length; j++) {
      const raw = dip[j];
      if (!STRONG_DIPLOMACY.has(raw)) continue;
      const other = keptStates.find((st) => st.i === j);
      if (!other || other.i === s.i) continue;
      const a = Math.min(s.i, j);
      const b = Math.max(s.i, j);
      // Vassal/Suzerain collapse to one directed "Vassalage" — order by lord.
      const isVassalage = raw === "Vassal" || raw === "Suzerain";
      const pairKey = `${a}:${b}:${isVassalage ? "vassalage" : raw.toLowerCase()}`;
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);

      const sa = keptStates.find((st) => st.i === a);
      const sb = keptStates.find((st) => st.i === b);
      let label;
      if (raw === "Ally") label = `${sa.name}–${sb.name}: Alliance`;
      else if (raw === "Enemy") label = `${sa.name}–${sb.name}: Enmity`;
      else if (raw === "Rival") label = `${sa.name}–${sb.name}: Rivalry`;
      else {
        // Vassalage: the state whose stance is "Suzerain" is the lord.
        const lord = raw === "Suzerain" ? s : other;
        const vassal = raw === "Suzerain" ? other : s;
        label = `${lord.name}–${vassal.name}: Vassalage`;
      }
      const links = [ref("state", a), ref("state", b)].filter(Boolean);
      push("relation", {
        id: mint(),
        name: label,
        __made: "diplomacy",
        institutions: links,
        x_azgaar_type: "diplomacy",
        x_azgaar_status: isVassalage ? "Vassalage" : raw,
      });
    }
  }

  // --- state campaigns → Event (only named wars; belligerents linked) -------
  // Real 1.13x exports carry `attacker`/`defender` state ids on a campaign
  // (the `rival` field our docs-derived first pass expected does not appear
  // on real exports — kept as a legacy fallback). A war shared between two
  // states is listed VERBATIM in both states' campaign arrays: dedupe on the
  // full identity (name+years+belligerents) and merge the owners, or the same
  // war mints twice. start/end are years, not links — never treat as such;
  // `end` is legitimately absent on ongoing wars.
  const campaignsSeen = new Map();
  for (const s of keptStates) {
    for (const c of s.campaigns ?? []) {
      if (!c || !c.name) continue; // murky/unnamed → skip (honest)
      const key = JSON.stringify([c.name, c.start ?? null, c.end ?? null, c.attacker ?? null, c.defender ?? null]);
      const prior = campaignsSeen.get(key);
      if (prior) {
        prior.owners.push(s);
        continue;
      }
      campaignsSeen.set(key, { c, owners: [s] });
    }
  }
  for (const { c, owners } of campaignsSeen.values()) {
    const attacker = keptStates.find((s) => s.i === c.attacker);
    const defender = keptStates.find((s) => s.i === c.defender);
    const belligerents = [
      ...new Set(
        [
          ref("state", c.attacker),
          ref("state", c.defender),
          ref("state", c.rival), // legacy field, pre-attacker/defender exports
          ...owners.map((s) => ref("state", s.i)),
        ].filter(Boolean)
      ),
    ];
    const description =
      attacker && defender
        ? `War between ${attacker.name} and ${defender.name}.`
        : `Campaign of ${owners.map((s) => s.name).join(", ")}.`;
    push("event", {
      id: mint(),
      name: c.name,
      description,
      supertype: "War",
      start_date: Number.isFinite(c.start) ? c.start : null,
      end_date: Number.isFinite(c.end) ? c.end : null,
      institutions: belligerents,
      x_azgaar_type: "campaign",
      x_azgaar_state: owners[0].i,
      ...(owners.length > 1 ? { x_azgaar_states: owners.map((s) => s.i) } : {}),
    });
  }

  // --- pack.events wars → Event (FMG 1.159.0 and later) ----------------------
  // From 1.159.0 a state has no `campaigns`: wars, alliances, vassalages, battles and the
  // user's own events are one dated list, `pack.events`, its id `.i` (not the array index).
  // Only wars are read, into the same Event as a campaign; the other types are counted by
  // the report (src/report.js). A date is a string (`120`, `120-03`, `120-03-14T10:00`,
  // negative before the era): its year becomes the Event's date, the string rides along.
  for (const e of eventsOf(pack)) {
    if (e.type !== "war" || !e.name) continue;
    const sides = (ids) => (Array.isArray(ids) ? ids : []).map((i) => keptStates.find((s) => s.i === i)).filter(Boolean);
    const attackers = sides(e.attackers);
    const defenders = sides(e.defenders);
    const note = htmlToText(e.note);
    const description = [
      attackers.length && defenders.length
        ? `War between ${attackers[0].name} and ${defenders[0].name}.`
        : attackers.length
          ? `War of ${attackers.map((s) => s.name).join(", ")}.`
          : null,
      note || null,
    ]
      .filter(Boolean)
      .join("\n\n");
    push("event", {
      id: mint(),
      name: e.name,
      description,
      supertype: "War",
      start_date: yearOf(e.start),
      end_date: yearOf(e.end),
      institutions: [...new Set([...attackers, ...defenders].map((s) => ref("state", s.i)).filter(Boolean))],
      x_azgaar_id: e.i ?? null,
      x_azgaar_type: "event",
      x_azgaar_event_type: "war",
      x_azgaar_start: e.start ?? null,
      x_azgaar_end: e.end ?? null,
      x_azgaar_attackers: Array.isArray(e.attackers) ? e.attackers : null,
      x_azgaar_defenders: Array.isArray(e.defenders) ? e.defenders : null,
    });
  }

  // --- provinces → Location -------------------------------------------------
  for (const p of keptProvinces) {
    const stateName = keptStates.find((s) => s.i === p.state)?.name;
    push("location", {
      id: ref("province", p.i),
      name: p.fullName || p.name || `Province ${p.i}`,
      __made: p.fullName || p.name ? null : "province-unnamed",
      description: stateName ? `Administrative region of ${stateName}.` : "",
      supertype: "Administrative Region",
      subtype: p.formName || "",
      primary_power: ref("state", p.state), // province's state == controlling Institution
      x_azgaar_id: p.i,
      x_azgaar_type: "province",
      x_azgaar_state: p.state || null,
      x_azgaar_burg: p.burg || null,
    });
  }

  // Which province owns a burg? FMG doesn't store burg.province directly; it's
  // derivable via province.burg (capital) or the cell, which we don't parse.
  // We link the capital burg → its province via province.burg. Others: none.
  const provinceOfBurg = new Map();
  for (const p of keptProvinces) {
    if (p.burg) provinceOfBurg.set(p.burg, p.i);
  }

  // --- burgs → Location -----------------------------------------------------
  for (const b of keptBurgs) {
    const isPort = (b.port ?? 0) !== 0; // port is 0 or a water-feature id, NOT boolean
    const isCapital = b.capital === 1 || b.capital === true;
    const pop = realPopulation(b, settings);
    let subtype;
    if (isCapital) subtype = "Capital";
    else if (isPort) subtype = "Port";
    else if (pop === null) subtype = "Settlement";
    else if (pop >= CITY_MIN) subtype = "City";
    else if (pop >= TOWN_MIN) subtype = "Town";
    else subtype = "Village";

    const stateName = keptStates.find((s) => s.i === b.state)?.name;
    const popPhrase =
      pop !== null ? `approx ${pop} people` : `population data unscaled (raw ${b.population ?? "?"})`;
    const desc = [
      stateName ? `${subtype} in ${stateName}.` : `${subtype}.`,
      popPhrase + ".",
    ].join(" ");

    const provId = provinceOfBurg.get(b.i);
    push("location", {
      id: ref("burg", b.i),
      name: b.name || `Burg ${b.i}`,
      __made: b.name ? null : "burg-unnamed",
      description: desc,
      supertype: "Settlement",
      subtype,
      parent_location: provId ? ref("province", provId) : null,
      primary_power: ref("state", b.state),
      populations: ref("culture", b.culture) ? [ref("culture", b.culture)] : null,
      x_azgaar_id: b.i,
      x_azgaar_type: "burg",
      x_azgaar_state: b.state || null,
      x_azgaar_culture: b.culture || null,
      x_azgaar_port: isPort ? b.port : null,
      x_azgaar_population_raw: b.population ?? null,
      x_azgaar_x: b.x ?? null,
      x_azgaar_y: b.y ?? null,
      x_azgaar_coa: b.coa && typeof b.coa === "object" ? b.coa : null,
    });
  }

  // --- cultures → Collective ------------------------------------------------
  for (const c of keptCultures) {
    // optional: Azgaar gives a culture an ancestry ("Elfish", "Dwarven") in some culture sets
    const ancestry = typeof c.ancestry === "string" && c.ancestry !== "" ? c.ancestry : null;
    push("collective", {
      id: ref("culture", c.i),
      name: c.name || `Culture ${c.i}`,
      __made: c.name ? null : "culture-unnamed",
      description: ancestry ? `Ancestry: ${ancestry}.` : "",
      supertype: "Culture",
      subtype: c.type || "",
      x_azgaar_id: c.i,
      x_azgaar_type: "culture",
      x_azgaar_ancestry: ancestry,
    });
  }

  // --- religions → Institution ----------------------------------------------
  for (const r of keptReligions) {
    const descBits = [r.form ? `Form: ${r.form}.` : null, r.deity ? `Deity: ${r.deity}.` : null].filter(
      Boolean,
    );
    push("institution", {
      id: ref("religion", r.i),
      name: r.name || `Religion ${r.i}`,
      __made: r.name ? null : "religion-unnamed",
      description: descBits.join(" "),
      supertype: "Religion",
      subtype: r.type || "",
      x_azgaar_id: r.i,
      x_azgaar_type: "religion",
      x_azgaar_deity: r.deity || null,
      x_azgaar_form: r.form || null,
      x_azgaar_culture: r.culture || null,
    });
  }

  // --- rivers → Location ----------------------------------------------------
  for (const r of keptRivers) {
    const descBits = [
      r.length ? `Length ${r.length}.` : null,
      r.discharge ? `Discharge ${r.discharge}.` : null,
    ].filter(Boolean);
    push("location", {
      id: ref("river", r.i),
      name: r.name ? `${r.name}${r.type ? ` ${r.type}` : ""}` : `River ${r.i}`,
      __made: !r.name ? "river-unnamed" : r.type ? "river-typed" : null,
      description: descBits.join(" "),
      supertype: "Waterway",
      subtype: r.type || "",
      x_azgaar_id: r.i,
      x_azgaar_type: "river",
      x_azgaar_length: r.length ?? null,
      x_azgaar_discharge: r.discharge ?? null,
    });
  }

  // --- markers (with note) → Location ---------------------------------------
  for (const m of keptMarkers) {
    const note = noteOf(m);
    push("location", {
      id: idOf.get(key("marker", m.i)), // not ref(): for a marker, id 0 is no sentinel
      name: note.name || m.type || `Marker ${m.i}`,
      __made: note.name || m.type ? null : "marker-unnamed",
      description: htmlToText(note.legend),
      supertype: "Landmark",
      subtype: m.type || "Marker",
      x_azgaar_id: m.i,
      x_azgaar_type: "marker",
      x_azgaar_x: m.x ?? null,
      x_azgaar_y: m.y ?? null,
    });
  }

  return out;
}

function strip(obj) {
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    if (v === null || v === undefined || v === "") delete obj[k];
    else if (Array.isArray(v) && v.length === 0) delete obj[k];
  }
  return obj;
}
