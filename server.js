const express = require("express");
const fs = require("fs");
const path = require("path");
const cheerio = require("cheerio");
const iconv = require("iconv-lite");
const { RandomForestClassifier } = require("ml-random-forest");
const collector = require("./collector");

const app = express();
app.use(express.json());
app.use("/static", express.static(path.join(__dirname, "static")));

// --- CSV読み込み (サンプルデータ) ---
function loadSampleData() {
  const csv = fs.readFileSync(
    path.join(__dirname, "data", "sample_races.csv"),
    "utf-8"
  );
  const lines = csv.trim().split("\n");
  const headers = lines[0].split(",");
  return lines.slice(1).map((line) => {
    const vals = line.split(",");
    const row = {};
    headers.forEach((h, i) => (row[h] = vals[i]));
    return row;
  });
}

// --- エンコーダ ---
class LabelEncoder {
  constructor() { this.map = new Map(); this.counter = 0; }
  encode(val) {
    if (!val) return 0;
    if (!this.map.has(val)) this.map.set(val, ++this.counter);
    return this.map.get(val);
  }
}

// --- MLモデル ---
let rfModel = null;
let encoders = { jockey: new LabelEncoder(), sire: new LabelEncoder(), bms: new LabelEncoder() };
let modelReady = false;

function buildMLModel() {
  const data = collector.loadCollectedData();
  if (data.length < 50) {
    console.log(`Collected data too small (${data.length} rows), using scoring model`);
    modelReady = false;
    return;
  }

  console.log(`Training RF model with ${data.length} records...`);
  encoders = { jockey: new LabelEncoder(), sire: new LabelEncoder(), bms: new LabelEncoder() };

  const X = [];
  const y = [];

  for (const r of data) {
    const odds = parseFloat(r.odds);
    const pop = parseInt(r.popularity);
    const hw = parseFloat(r.horse_weight);
    const w = parseFloat(r.weight);
    const dist = parseInt(r.distance);
    const finish = parseInt(r.finish_position);

    if (isNaN(odds) || isNaN(finish) || odds <= 0) continue;

    const ageMatch = (r.sex_age || "").match(/(\d+)/);
    const age = ageMatch ? parseInt(ageMatch[1]) : 3;
    const surfaceVal = r.surface === "dirt" ? 1 : 0;
    const condMap = { good: 0, slightly_heavy: 1, heavy: 2, bad: 3 };
    const condVal = condMap[r.condition] || 0;

    X.push([
      odds,
      pop || 5,
      encoders.jockey.encode(r.jockey),
      age,
      hw || 480,
      w || 55,
      surfaceVal,
      dist || 1600,
      condVal,
      encoders.sire.encode(r.sire),
      encoders.bms.encode(r.broodmare_sire),
    ]);
    y.push(finish === 1 ? 1 : 0);
  }

  if (X.length < 50) {
    console.log("Not enough valid data for RF model");
    modelReady = false;
    return;
  }

  try {
    rfModel = new RandomForestClassifier({
      nEstimators: 100,
      maxDepth: 10,
      seed: 42,
    });
    rfModel.train(X, y);
    modelReady = true;
    console.log(`RF model trained: ${X.length} samples, ${X[0].length} features`);
  } catch (e) {
    console.error("RF model training failed:", e.message);
    modelReady = false;
  }
}

// --- スコアリングモデル (フォールバック) ---
function buildScoringModel(data) {
  const jockeyStats = {};
  data.forEach((r) => {
    const j = r.jockey;
    if (!jockeyStats[j]) jockeyStats[j] = { wins: 0, total: 0 };
    jockeyStats[j].total++;
    if (parseInt(r.finish_position) === 1) jockeyStats[j].wins++;
  });
  const jockeyWinRate = {};
  for (const [j, s] of Object.entries(jockeyStats)) {
    jockeyWinRate[j] = s.wins / s.total;
  }

  const popStats = {};
  data.forEach((r) => {
    const p = r.popularity;
    if (!popStats[p]) popStats[p] = { wins: 0, total: 0 };
    popStats[p].total++;
    if (parseInt(r.finish_position) === 1) popStats[p].wins++;
  });
  const popWinRate = {};
  for (const [p, s] of Object.entries(popStats)) {
    popWinRate[p] = s.wins / s.total;
  }

  const oddsRanges = [
    { min: 0, max: 3, wins: 0, total: 0 },
    { min: 3, max: 6, wins: 0, total: 0 },
    { min: 6, max: 10, wins: 0, total: 0 },
    { min: 10, max: 20, wins: 0, total: 0 },
    { min: 20, max: 999, wins: 0, total: 0 },
  ];
  data.forEach((r) => {
    const odds = parseFloat(r.odds);
    const range = oddsRanges.find((rng) => odds >= rng.min && odds < rng.max);
    if (range) {
      range.total++;
      if (parseInt(r.finish_position) === 1) range.wins++;
    }
  });
  const oddsWinRate = oddsRanges.map((rng) => ({
    ...rng,
    rate: rng.total > 0 ? rng.wins / rng.total : 0,
  }));

  return { jockeyWinRate, popWinRate, oddsWinRate };
}

// --- 予測 ---
function predict(scoringModel, horses, courseInfo) {
  const surface = courseInfo?.surface || "turf";
  const distance = parseInt(courseInfo?.distance) || 1600;
  const condition = courseInfo?.condition || "good";

  let distCat;
  if (distance <= 1200) distCat = "sprint";
  else if (distance <= 1600) distCat = "mile";
  else if (distance <= 2200) distCat = "mid";
  else distCat = "long";

  const condWeight = { good: 0, slightly_heavy: 0.3, heavy: 0.6, bad: 0.9 };
  const condFactor = condWeight[condition] || 0;
  const condMap = { good: 0, slightly_heavy: 1, heavy: 2, bad: 3 };

  const results = horses.map((h) => {
    const odds = parseFloat(h.odds) || 10;
    const pop = String(h.popularity || "5");
    const hw = parseFloat(h.horse_weight) || 480;
    const lastFinish = parseInt(h.last_finish) || 0;
    const avgFinish = parseFloat(h.avg_finish) || 0;
    const topRate = parseFloat(h.top2_rate) || 0;
    const age = parseInt(h.age) || 3;
    const w = parseFloat(h.weight) || 55;
    const sire = h.sire || "";
    const bms = h.broodmare_sire || "";

    // --- RFモデルがあればそちらを使用 ---
    let rfProb = null;
    if (modelReady && rfModel) {
      try {
        const feat = [
          odds, parseInt(pop) || 5,
          encoders.jockey.encode(h.jockey), age, hw, w,
          surface === "dirt" ? 1 : 0, distance,
          condMap[condition] || 0,
          encoders.sire.encode(sire),
          encoders.bms.encode(bms),
        ];
        const pred = rfModel.predict([feat]);
        // predictProbability がなければ predict の結果を使う
        if (typeof rfModel.predictProbability === "function") {
          const probs = rfModel.predictProbability([feat]);
          rfProb = probs[0][1] || 0;
        } else {
          rfProb = pred[0] === 1 ? 0.7 : 0.3;
        }
      } catch {
        rfProb = null;
      }
    }

    // --- 騎手評価 ---
    const jockeyRaw = scoringModel.jockeyWinRate[h.jockey] || 0.1;
    const jockeyScore = Math.min(jockeyRaw * 2, 1);

    // --- オッズ・人気評価 ---
    const oddsRange = scoringModel.oddsWinRate.find(
      (r) => odds >= r.min && odds < r.max
    );
    const oddsRaw = oddsRange ? oddsRange.rate : 0.05;
    const popRaw = scoringModel.popWinRate[pop] || 0.05;
    const oddsPopScore = Math.min((oddsRaw + popRaw) * 1.5, 1);

    // --- 過去成績評価 ---
    let pastScore = 0.3;
    if (lastFinish > 0 || avgFinish > 0 || topRate > 0) {
      const lastScore = lastFinish > 0 ? Math.max(0, 1 - (lastFinish - 1) * 0.15) : 0.3;
      const avgScore = avgFinish > 0 ? Math.max(0, 1 - (avgFinish - 1) * 0.12) : 0.3;
      const rateScore = topRate / 100;
      pastScore = lastScore * 0.4 + avgScore * 0.35 + rateScore * 0.25;
    }

    // --- コース適性評価 ---
    let distScore;
    if (distCat === "sprint") distScore = Math.max(0, 1 - Math.abs(hw - 455) / 80);
    else if (distCat === "mile") distScore = Math.max(0, 1 - Math.abs(hw - 475) / 80);
    else if (distCat === "mid") distScore = Math.max(0, 1 - Math.abs(hw - 485) / 80);
    else distScore = Math.max(0, 1 - Math.abs(hw - 480) / 70);
    if (surface === "dirt") distScore = Math.max(0, 1 - Math.abs(hw - 490) / 70);
    const heavyBonus = condFactor * (hw >= 480 ? 0.15 : -0.05);
    const courseScore = Math.min(Math.max(distScore + heavyBonus, 0), 1);

    // --- 血統評価 ---
    let bloodScore = 0.3;
    if (modelReady && sire) {
      // 収集データからの種牡馬勝率
      const collectedData = collector.loadCollectedData();
      const sireStats = { wins: 0, total: 0 };
      for (const d of collectedData) {
        if (d.sire === sire) {
          sireStats.total++;
          if (parseInt(d.finish_position) === 1) sireStats.wins++;
        }
      }
      if (sireStats.total > 5) {
        bloodScore = Math.min(sireStats.wins / sireStats.total * 5, 1);
      }
    }

    // --- 総合スコア ---
    let totalScore;
    if (rfProb !== null) {
      // RFモデルの予測値(50%) + スコアリング(50%)のブレンド
      const scoringScore =
        jockeyScore * 0.15 + oddsPopScore * 0.15 + pastScore * 0.25 +
        courseScore * 0.2 + bloodScore * 0.1;
      // 過去成績の有無でRF比率を調整
      const rfWeight = (lastFinish > 0) ? 0.5 : 0.6;
      totalScore = rfProb * rfWeight + scoringScore * (1 - rfWeight);
    } else {
      totalScore =
        jockeyScore * 0.15 + oddsPopScore * 0.15 + pastScore * 0.3 +
        courseScore * 0.2 + bloodScore * 0.2;
    }

    return {
      horse_name: h.horse_name,
      umaban: h.umaban || "",
      jockey: h.jockey,
      odds: h.odds,
      sire: sire,
      broodmare_sire: bms,
      win_probability: 0,
      _rawScore: totalScore,
      breakdown: {
        jockey: Math.round(jockeyScore * 100),
        odds: Math.round(oddsPopScore * 100),
        past: Math.round(pastScore * 100),
        course: Math.round(courseScore * 100),
        blood: Math.round(bloodScore * 100),
      },
    };
  });

  const totalRaw = results.reduce((s, r) => s + r._rawScore, 0);
  results.forEach((r) => {
    r.win_probability = Math.round((r._rawScore / totalRaw) * 1000) / 10;
    delete r._rawScore;
  });

  results.sort((a, b) => b.win_probability - a.win_probability);

  const marks = ["◎", "○", "▲", "△"];
  results.forEach((r, i) => {
    r.rank = i + 1;
    r.mark = marks[i] || "";
  });

  const umaren = [];
  if (results.length >= 2) {
    const pairs = [[0, 1], [0, 2], [0, 3], [1, 2]];
    for (const [a, b] of pairs) {
      if (results[a] && results[b]) {
        umaren.push({
          horse_a: results[a].horse_name,
          horse_b: results[b].horse_name,
          umaban_a: results[a].umaban,
          umaban_b: results[b].umaban,
          mark_a: results[a].mark,
          mark_b: results[b].mark,
          label: `${results[a].mark}-${results[b].mark}`,
          confidence: Math.round(
            (results[a].win_probability + results[b].win_probability) * 10
          ) / 10,
        });
      }
    }
  }

  return { results, umaren, modelType: modelReady ? "RandomForest" : "Scoring" };
}

// --- モデル初期化 ---
const sampleData = loadSampleData();
const scoringModel = buildScoringModel(
  collector.loadCollectedData().length > 50
    ? collector.loadCollectedData()
    : sampleData
);
buildMLModel();
console.log("AI model ready:", modelReady ? "RandomForest" : "Scoring (fallback)");

// --- netkeiba.comスクレイピング (出馬表) ---
async function fetchNetkeibaPage(url) {
  const headers = {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    Accept: "text/html,application/xhtml+xml",
    "Accept-Language": "ja,en;q=0.9",
  };
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`ページの取得に失敗しました (${res.status})`);
  const buffer = Buffer.from(await res.arrayBuffer());
  const rawText = buffer.toString("utf-8");
  if (rawText.includes("charset=euc-jp") || rawText.includes("EUC-JP") || rawText.includes("\ufffd")) {
    return iconv.decode(buffer, "euc-jp");
  }
  return rawText;
}

async function scrapeHorsePastResults(horseId) {
  try {
    const html = await fetchNetkeibaPage(`https://db.netkeiba.com/horse/${horseId}/`);
    const $ = cheerio.load(html);
    const finishes = [];

    // 血統情報も取得
    let sire = "";
    let broodmareSire = "";
    const bloodTable = $("table.blood_table, table[class*='blood']");
    if (bloodTable.length > 0) {
      const rows = bloodTable.find("tr");
      sire = rows.eq(0).find("td a").first().text().trim();
      if (rows.length >= 3) {
        broodmareSire = rows.eq(2).find("td a").first().text().trim();
      }
    }

    $("table.db_h_race_results tbody tr").each((i, row) => {
      if (i >= 5) return false;
      const pos = $(row).find("td:nth-child(12)").text().trim();
      const posNum = parseInt(pos);
      if (!isNaN(posNum)) finishes.push(posNum);
    });

    if (finishes.length === 0)
      return { last_finish: 0, avg_finish: 0, top2_rate: 0, sire, broodmare_sire: broodmareSire };

    const lastFinish = finishes[0];
    const avgFinish = Math.round((finishes.reduce((a, b) => a + b, 0) / finishes.length) * 10) / 10;
    const top2Count = finishes.filter((f) => f <= 2).length;
    const top2Rate = Math.round((top2Count / finishes.length) * 100);

    return { last_finish: lastFinish, avg_finish: avgFinish, top2_rate: top2Rate, sire, broodmare_sire: broodmareSire };
  } catch {
    return { last_finish: 0, avg_finish: 0, top2_rate: 0, sire: "", broodmare_sire: "" };
  }
}

async function scrapeNetkeiba(url) {
  const match = url.match(/race_id=(\d+)/);
  if (!match) throw new Error("無効なURLです。netkeiba.comのレースURLを入力してください");

  const raceId = match[1];
  const shutubaUrl = `https://race.netkeiba.com/race/shutuba.html?race_id=${raceId}`;
  const html = await fetchNetkeibaPage(shutubaUrl);
  const $ = cheerio.load(html);

  const titleText = $("title").text().trim();
  const titleMatch = titleText.match(/(.+?)\s*出馬表\s*\|\s*(\S+)\s*(\S+)/);
  let raceName = titleMatch
    ? `${titleMatch[3]} ${titleMatch[1]}`
    : $(".RaceName").text().trim() || $("h1").first().text().trim() || "不明なレース";

  const raceDataText = $(".RaceList_Item02, .RaceData01, .RaceData").text();
  let surface = "turf";
  let distance = 1600;
  let condition = "good";

  const courseMatch = raceDataText.match(/(芝|ダ)\s*(\d{3,5})/);
  if (courseMatch) {
    surface = courseMatch[1] === "ダ" ? "dirt" : "turf";
    distance = parseInt(courseMatch[2]);
  }
  const condMatch = raceDataText.match(/(良|稍重|重|不良)/);
  if (condMatch) {
    const condMap = { 良: "good", 稍重: "slightly_heavy", 重: "heavy", 不良: "bad" };
    condition = condMap[condMatch[1]] || "good";
  }

  const horses = [];
  const seenHorses = new Set();
  const horseIds = [];

  $("table.Shutuba_Table tbody tr").each((_, row) => {
    const $row = $(row);
    const horseInfoTd = $row.find("td.HorseInfo");
    if (horseInfoTd.length === 0) return;

    const horseLink = horseInfoTd.find("a").first();
    const horseName = horseLink.text().trim();
    if (!horseName || seenHorses.has(horseName)) return;
    seenHorses.add(horseName);

    const umaban = $row.find('td[class*="Umaban"]').first().text().trim() || "";
    const href = horseLink.attr("href") || "";
    const idMatch = href.match(/horse\/(\d+)/);
    const horseId = idMatch ? idMatch[1] : null;

    const jockey = $row.find("td.Jockey a").first().text().trim().replace(/^[▲△★◇☆]/, "");

    let age = "3";
    const bareiText = $row.find("td.Barei").text().trim() || $row.find('td[class*="Barei"]').text().trim();
    if (bareiText) { const m = bareiText.match(/(\d+)/); if (m) age = m[1]; }

    let weight = "57";
    $row.find("td.Txt_C").each((_, td) => {
      const t = $(td).text().trim();
      if (t.match(/^\d{2}(\.\d)?$/) && parseFloat(t) >= 48 && parseFloat(t) <= 62) weight = t;
    });

    let horseWeight = "480";
    const wt = $row.find("td.Weight").text().trim();
    if (wt) { const m = wt.match(/^(\d{3,})/); if (m) horseWeight = m[1]; }

    let odds = "0";
    const os = $row.find('span[id^="odds-1"]').first().text().trim();
    if (os && os !== "---.-" && !isNaN(parseFloat(os))) odds = os;

    let popularity = "0";
    const ns = $row.find('span[id^="ninki-1"]').first().text().trim();
    if (ns && ns !== "**" && parseInt(ns) > 0) popularity = ns;
    else {
      const nt = $row.find("td.Popular_Ninki").text().trim();
      if (nt && nt !== "**" && parseInt(nt) > 0) popularity = nt;
    }

    horses.push({
      horse_name: horseName, umaban, jockey, weight, odds, popularity, age,
      horse_weight: horseWeight,
      last_finish: 0, avg_finish: 0, top2_rate: 0,
      sire: "", broodmare_sire: "",
    });
    horseIds.push(horseId);
  });

  if (horses.length === 0) throw new Error("出走馬データを取得できませんでした");

  // 過去成績 + 血統を並列取得
  const pastResults = await Promise.all(
    horseIds.map((id) =>
      id ? scrapeHorsePastResults(id) : Promise.resolve({ last_finish: 0, avg_finish: 0, top2_rate: 0, sire: "", broodmare_sire: "" })
    )
  );
  horses.forEach((h, i) => {
    h.last_finish = pastResults[i].last_finish;
    h.avg_finish = pastResults[i].avg_finish;
    h.top2_rate = pastResults[i].top2_rate;
    h.sire = pastResults[i].sire || "";
    h.broodmare_sire = pastResults[i].broodmare_sire || "";
  });

  const hasOdds = horses.some((h) => parseFloat(h.odds) > 0);
  if (!hasOdds) horses.forEach((h, i) => { h.odds = String(Math.round((2 + i * 3.5) * 10) / 10); });
  if (horses.every((h) => h.popularity === "0")) {
    [...horses].map((h, i) => ({ h, i })).sort((a, b) => parseFloat(a.h.odds) - parseFloat(b.h.odds))
      .forEach(({ h }, rank) => (h.popularity = String(rank + 1)));
  }

  return { raceName, horses, courseInfo: { surface, distance, condition } };
}

// --- データ収集状態 ---
let collectingStatus = { running: false, progress: null, result: null };

// --- ルーティング ---
app.get("/", (req, res) => {
  const jockeys = [...new Set(sampleData.map((r) => r.jockey))].sort();
  let html = fs.readFileSync(path.join(__dirname, "templates", "index.html"), "utf-8");
  const optionsHtml = jockeys.map((j) => `<option value="${j}">${j}</option>`).join("\n");
  html = html.replace("{{JOCKEY_OPTIONS}}", optionsHtml);
  res.send(html);
});

app.post("/predict", (req, res) => {
  const { horses, courseInfo } = req.body;
  if (!horses || horses.length < 2) return res.status(400).json({ error: "2頭以上の馬を入力してください" });
  const prediction = predict(scoringModel, horses, courseInfo);
  res.json(prediction);
});

app.post("/scrape", async (req, res) => {
  const { url } = req.body;
  if (!url) return res.status(400).json({ error: "URLを入力してください" });
  try {
    const data = await scrapeNetkeiba(url);
    res.json(data);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get("/past_races", (req, res) => {
  const data = sampleData;
  const races = {};
  data.forEach((r) => {
    const id = r.race_id;
    if (!races[id]) races[id] = { race_name: r.race_name, horses: [] };
    races[id].horses.push({
      horse_name: r.horse_name, jockey: r.jockey,
      odds: r.odds, finish_position: parseInt(r.finish_position),
    });
  });
  for (const race of Object.values(races)) race.horses.sort((a, b) => a.finish_position - b.finish_position);
  res.json({ races });
});

// --- データ収集API ---
app.get("/collect/stats", (req, res) => {
  res.json({ stats: collector.getDataStats(), modelType: modelReady ? "RandomForest" : "Scoring" });
});

app.post("/collect/start", (req, res) => {
  if (collectingStatus.running) return res.json({ error: "収集中です", status: collectingStatus });
  const months = parseInt(req.body.months) || 3;

  collectingStatus = { running: true, progress: null, result: null };

  collector.collectData(months, (progress) => {
    collectingStatus.progress = progress;
  }).then((result) => {
    collectingStatus = { running: false, progress: null, result };
    // モデル再学習
    const collected = collector.loadCollectedData();
    if (collected.length > 50) {
      Object.assign(scoringModel, buildScoringModel(collected));
    }
    buildMLModel();
    console.log("Model retrained after data collection");
  }).catch((err) => {
    collectingStatus = { running: false, progress: null, result: { error: err.message } };
  });

  res.json({ started: true, months });
});

app.get("/collect/progress", (req, res) => {
  res.json(collectingStatus);
});

const PORT = 5000;
const HOST = "0.0.0.0";
app.listen(PORT, HOST, () => {
  console.log(`Server running at http://${HOST}:${PORT}`);
});
