const cheerio = require("cheerio");
const iconv = require("iconv-lite");
const fs = require("fs");
const path = require("path");

const DATA_DIR = path.join(__dirname, "data");
const COLLECTED_CSV = path.join(DATA_DIR, "collected_races.csv");
const BLOODLINE_CACHE_FILE = path.join(DATA_DIR, "bloodline_cache.json");
const DELAY_MS = 1500;

const CSV_HEADER =
  "race_id,race_date,race_name,course,surface,distance,condition," +
  "finish_position,umaban,horse_name,horse_id,jockey,sex_age,weight," +
  "horse_weight,odds,popularity,time,sire,broodmare_sire";

// --- ユーティリティ ---
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchPage(url) {
  const res = await fetch(url, {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      Accept: "text/html,application/xhtml+xml",
      "Accept-Language": "ja,en;q=0.9",
    },
  });
  if (!res.ok) return null;
  const buffer = Buffer.from(await res.arrayBuffer());
  const raw = buffer.toString("utf-8");
  if (raw.includes("EUC-JP") || raw.includes("euc-jp") || raw.includes("\ufffd")) {
    return iconv.decode(buffer, "euc-jp");
  }
  return raw;
}

// --- 血統キャッシュ ---
let bloodlineCache = {};

function loadBloodlineCache() {
  try {
    if (fs.existsSync(BLOODLINE_CACHE_FILE)) {
      bloodlineCache = JSON.parse(fs.readFileSync(BLOODLINE_CACHE_FILE, "utf-8"));
    }
  } catch {
    bloodlineCache = {};
  }
}

function saveBloodlineCache() {
  fs.writeFileSync(BLOODLINE_CACHE_FILE, JSON.stringify(bloodlineCache), "utf-8");
}

// --- 馬の血統情報を取得 ---
async function getHorseBloodline(horseId) {
  if (bloodlineCache[horseId]) return bloodlineCache[horseId];

  await sleep(DELAY_MS);
  const html = await fetchPage(`https://db.netkeiba.com/horse/${horseId}/`);
  if (!html) {
    bloodlineCache[horseId] = { sire: "", broodmare_sire: "" };
    return bloodlineCache[horseId];
  }

  const $ = cheerio.load(html);
  let sire = "";
  let broodmareSire = "";

  // 血統テーブルから父・母父を取得
  const bloodTable = $("table.blood_table, table[class*='blood']");
  if (bloodTable.length > 0) {
    const rows = bloodTable.find("tr");
    // 1行目1列目が父
    sire = rows.eq(0).find("td a").first().text().trim();
    // 3行目1列目が母父 (母の父)
    if (rows.length >= 3) {
      broodmareSire = rows.eq(2).find("td a").first().text().trim();
    }
  }

  // 代替パターン: プロフィールテーブル
  if (!sire) {
    $("table").each((_, tbl) => {
      const text = $(tbl).text();
      if (text.includes("父") || text.includes("母父")) {
        $(tbl).find("tr").each((_, tr) => {
          const th = $(tr).find("th, td").first().text().trim();
          const val = $(tr).find("td a, td").last().text().trim();
          if (th.includes("父") && !th.includes("母")) sire = sire || val;
          if (th.includes("母父")) broodmareSire = broodmareSire || val;
        });
      }
    });
  }

  bloodlineCache[horseId] = {
    sire: sire.replace(/,/g, ""),
    broodmare_sire: broodmareSire.replace(/,/g, ""),
  };
  return bloodlineCache[horseId];
}

// --- JRA開催日を取得 ---
function getJRADates(months) {
  const dates = [];
  const now = new Date();
  for (let m = 0; m < months; m++) {
    const target = new Date(now.getFullYear(), now.getMonth() - m, 1);
    const year = target.getFullYear();
    const month = target.getMonth();
    // その月の全土日を生成
    for (let d = 1; d <= 31; d++) {
      const dt = new Date(year, month, d);
      if (dt.getMonth() !== month) break;
      const day = dt.getDay();
      if (day === 0 || day === 6) {
        // 土日
        const ymd =
          dt.getFullYear().toString() +
          String(dt.getMonth() + 1).padStart(2, "0") +
          String(dt.getDate()).padStart(2, "0");
        dates.push(ymd);
      }
    }
  }
  return dates.sort();
}

// --- ある日のレースID一覧を取得 ---
async function getRaceIdsForDate(dateStr) {
  const html = await fetchPage(
    `https://db.netkeiba.com/race/list/${dateStr}/`
  );
  if (!html) return [];

  const $ = cheerio.load(html);
  const raceIds = [];

  $('a[href*="/race/"]').each((_, el) => {
    const href = $(el).attr("href") || "";
    const m = href.match(/\/race\/(\d{12})\//);
    if (m && !raceIds.includes(m[1])) {
      raceIds.push(m[1]);
    }
  });

  return raceIds;
}

// --- レース結果をスクレイピング ---
async function scrapeRaceResult(raceId) {
  const html = await fetchPage(`https://db.netkeiba.com/race/${raceId}/`);
  if (!html) return null;

  const $ = cheerio.load(html);

  // レース情報
  const raceNameEl = $("h1, .racedata h1, dl.racedata h1");
  const raceName = raceNameEl.text().trim().replace(/,/g, " ") || "不明";

  // コース情報 ("芝右 2000m" "ダ左 1200m" など)
  const raceDataText = $("diary_snap, .racedata, dl.racedata, .data_intro, p, span")
    .text();

  let surface = "turf";
  let distance = 0;
  let condition = "good";
  let course = "";

  const courseMatch = raceDataText.match(/(芝|ダ)[^\d]*(\d{3,5})/);
  if (courseMatch) {
    surface = courseMatch[1] === "ダ" ? "dirt" : "turf";
    distance = parseInt(courseMatch[2]);
  }
  const condMatch = raceDataText.match(/馬場:?\s*(良|稍重|重|不良)/);
  if (condMatch) {
    const condMap = { 良: "good", 稍重: "slightly_heavy", 重: "heavy", 不良: "bad" };
    condition = condMap[condMatch[1]] || "good";
  }
  // 開催場
  const courseNames = ["札幌", "函館", "福島", "新潟", "東京", "中山", "中京", "京都", "阪神", "小倉"];
  for (const c of courseNames) {
    if (raceDataText.includes(c)) { course = c; break; }
  }

  // 日付
  const dateMatch = raceDataText.match(/(\d{4})年(\d{1,2})月(\d{1,2})日/);
  const raceDate = dateMatch
    ? `${dateMatch[1]}-${dateMatch[2].padStart(2, "0")}-${dateMatch[3].padStart(2, "0")}`
    : "";

  // 結果テーブル
  const rows = [];
  const horseIdsToFetch = [];

  $("table.race_table_01 tbody tr, table[class*='race_table'] tbody tr").each(
    (_, row) => {
      const $row = $(row);
      const tds = $row.find("td");
      if (tds.length < 10) return;

      const finishPos = tds.eq(0).text().trim();
      if (!/^\d+$/.test(finishPos)) return; // 中止、取消などスキップ

      const umaban = tds.eq(1).text().trim() || tds.eq(2).text().trim();
      const horseName = tds.find("a[href*='/horse/']").first().text().trim().replace(/,/g, "");
      const horseHref = tds.find("a[href*='/horse/']").first().attr("href") || "";
      const horseIdMatch = horseHref.match(/horse\/(\d+)/);
      const horseId = horseIdMatch ? horseIdMatch[1] : "";

      const sexAge = tds.eq(4).text().trim();
      const weight = tds.eq(5).text().trim();
      const jockey = tds.find("a[href*='/jockey/']").first().text().trim().replace(/,/g, "");

      const time = tds.eq(7).text().trim();

      // オッズ・人気 (末尾近くの列)
      let odds = "";
      let popularity = "";
      // 通常は後ろから3, 2番目あたり
      for (let i = tds.length - 1; i >= 8; i--) {
        const t = tds.eq(i).text().trim();
        if (/^\d+$/.test(t) && !popularity) {
          popularity = t;
        } else if (/^\d+(\.\d+)?$/.test(t) && !odds && parseFloat(t) >= 1) {
          odds = t;
        }
        if (odds && popularity) break;
      }

      // 馬体重
      let horseWeight = "";
      for (let i = 8; i < tds.length; i++) {
        const t = tds.eq(i).text().trim();
        if (/^\d{3,}\([+-]?\d+\)$/.test(t)) {
          const wm = t.match(/^(\d+)/);
          if (wm) horseWeight = wm[1];
          break;
        }
      }

      rows.push({
        race_id: raceId,
        race_date: raceDate,
        race_name: raceName,
        course,
        surface,
        distance,
        condition,
        finish_position: finishPos,
        umaban,
        horse_name: horseName,
        horse_id: horseId,
        jockey,
        sex_age: sexAge,
        weight,
        horse_weight: horseWeight,
        odds,
        popularity,
        time,
        sire: "",
        broodmare_sire: "",
      });

      if (horseId) horseIdsToFetch.push({ idx: rows.length - 1, horseId });
    }
  );

  // 血統情報を取得 (バッチ、キャッシュあり)
  for (const { idx, horseId } of horseIdsToFetch) {
    const bl = await getHorseBloodline(horseId);
    rows[idx].sire = bl.sire;
    rows[idx].broodmare_sire = bl.broodmare_sire;
  }

  return rows;
}

// --- メイン収集関数 ---
async function collectData(months = 12, onProgress = null) {
  loadBloodlineCache();

  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

  // 既存データのrace_idを取得 (重複防止)
  const existingIds = new Set();
  if (fs.existsSync(COLLECTED_CSV)) {
    const lines = fs.readFileSync(COLLECTED_CSV, "utf-8").trim().split("\n");
    for (let i = 1; i < lines.length; i++) {
      const id = lines[i].split(",")[0];
      if (id) existingIds.add(id);
    }
  }

  const dates = getJRADates(months);
  const totalDates = dates.length;
  let processed = 0;
  let newRaces = 0;
  let newRows = 0;

  // CSVファイルがなければヘッダーを書く
  if (!fs.existsSync(COLLECTED_CSV)) {
    fs.writeFileSync(COLLECTED_CSV, CSV_HEADER + "\n", "utf-8");
  }

  for (const dateStr of dates) {
    processed++;
    if (onProgress) {
      onProgress({
        phase: "dates",
        current: processed,
        total: totalDates,
        date: dateStr,
        newRaces,
        newRows,
      });
    }

    await sleep(DELAY_MS);
    const raceIds = await getRaceIdsForDate(dateStr);

    for (const raceId of raceIds) {
      if (existingIds.has(raceId)) continue;

      await sleep(DELAY_MS);
      const rows = await scrapeRaceResult(raceId);
      if (!rows || rows.length === 0) continue;

      // CSVに追記
      const csvLines = rows.map((r) =>
        [
          r.race_id, r.race_date, r.race_name, r.course, r.surface,
          r.distance, r.condition, r.finish_position, r.umaban,
          r.horse_name, r.horse_id, r.jockey, r.sex_age, r.weight,
          r.horse_weight, r.odds, r.popularity, r.time,
          r.sire, r.broodmare_sire,
        ].join(",")
      );
      fs.appendFileSync(COLLECTED_CSV, csvLines.join("\n") + "\n", "utf-8");

      existingIds.add(raceId);
      newRaces++;
      newRows += rows.length;

      if (onProgress) {
        onProgress({
          phase: "races",
          current: processed,
          total: totalDates,
          date: dateStr,
          newRaces,
          newRows,
          raceId,
        });
      }
    }

    // 定期的に血統キャッシュを保存
    if (processed % 5 === 0) saveBloodlineCache();
  }

  saveBloodlineCache();

  return { totalDates: processed, newRaces, newRows };
}

// --- データ読み込み ---
function loadCollectedData() {
  if (!fs.existsSync(COLLECTED_CSV)) return [];
  const csv = fs.readFileSync(COLLECTED_CSV, "utf-8");
  const lines = csv.trim().split("\n");
  if (lines.length <= 1) return [];
  const headers = lines[0].split(",");
  return lines.slice(1).map((line) => {
    const vals = line.split(",");
    const row = {};
    headers.forEach((h, i) => (row[h] = vals[i] || ""));
    return row;
  });
}

function getDataStats() {
  const data = loadCollectedData();
  if (data.length === 0)
    return { total: 0, races: 0, horses: 0, dateRange: "" };
  const raceIds = new Set(data.map((r) => r.race_id));
  const horseNames = new Set(data.map((r) => r.horse_name));
  const dates = data.map((r) => r.race_date).filter(Boolean).sort();
  return {
    total: data.length,
    races: raceIds.size,
    horses: horseNames.size,
    dateRange: dates.length > 0 ? `${dates[0]} ~ ${dates[dates.length - 1]}` : "",
  };
}

module.exports = {
  collectData,
  loadCollectedData,
  getDataStats,
  COLLECTED_CSV,
};
