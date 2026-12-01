const express = require('express');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const app = express();

app.use(express.json());
app.use(express.static('public'));

// ==========================================
// 1. CONFIGURATION
// ==========================================
const BASE = 'https://www.sportybet.com';
const PAYSTACK_SECRET = process.env.PAYSTACK_SECRET_KEY || 'sk_test_YOUR_SECRET_KEY_HERE';
const PLAN_CODE = process.env.PAYSTACK_PLAN_CODE || 'PLN_YOUR_WEEKLY_PLAN_CODE_HERE';
const BASE_URL = process.env.BASE_URL || 'http://localhost:9000';
const MONGO_URI = process.env.MONGO_URI || 'mongodb+srv://<user>:<password>@cluster0.xxxxx.mongodb.net/sportybet';
const JWT_SECRET = process.env.JWT_SECRET || 'super_secret_key_123';
const SPORTS_DB_KEY = '123'; 

const HEADERS = {
    'Accept': 'application/json, text/plain, */*',
    'Accept-Language': 'en-US,en;q=0.9',
    'Content-Type': 'application/json',
    'Current-Country': 'NG',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36',
    'Referer': 'https://www.sportybet.com/ng/sport/football',
    'Origin': 'https://www.sportybet.com'
};

// ==========================================
// 2. MONGODB & SCHEMA
// ==========================================
mongoose.connect(MONGO_URI)
    .then(() => console.log("✅ Connected to MongoDB"))
    .catch(err => console.error("❌ MongoDB Connection Error:", err));

const userSchema = new mongoose.Schema({
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    password: { type: String, required: true },
    isVerified: { type: Boolean, default: true },
    isPremium: { type: Boolean, default: false },
    validUntil: { type: Date, default: null },
    splitCount: { type: Number, default: 0 },
    lastSplitDate: { type: Date, default: null }
});
const User = mongoose.model('User', userSchema);

// ==========================================
// 3. AUTHENTICATION
// ==========================================
app.post('/api/register', async (req, res) => {
    try {
        const { email, password } = req.body;
        let user = await User.findOne({ email });
        if (user) return res.status(400).json({ error: "User already exists" });
        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(password, salt);
        user = new User({ email, password: hashedPassword, isVerified: true });
        await user.save();
        res.json({ message: "Registration successful. Please login." });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/login', async (req, res) => {
    try {
        const { email, password } = req.body;
        const user = await User.findOne({ email });
        if (!user) return res.status(400).json({ error: "Invalid credentials" });
        const isMatch = await bcrypt.compare(password, user.password);
        if (!isMatch) return res.status(400).json({ error: "Invalid credentials" });
        const token = jwt.sign({ email: user.email }, JWT_SECRET, { expiresIn: '7d' });
        res.json({ token, isPremium: user.isPremium });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

function authenticateToken(req, res, next) {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];
    if (!token) return res.status(401).json({ error: "Please login first." });
    jwt.verify(token, JWT_SECRET, (err, user) => {
        if (err) return res.status(403).json({ error: "Session expired." });
        req.user = user; next();
    });
}

// ==========================================
// 4. PAYSTACK
// ==========================================
app.post('/api/subscribe', authenticateToken, async (req, res) => {
    const email = req.user.email; 
    try {
        const response = await fetch('https://api.paystack.co/transaction/initialize', {
            method: 'POST',
            headers: { Authorization: `Bearer ${PAYSTACK_SECRET}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, plan: PLAN_CODE, callback_url: `${BASE_URL}/verify-payment?email=${encodeURIComponent(email)}` })
        });
        const data = await response.json();
        if (!data.status) return res.status(400).json({ error: data.message });
        res.json({ url: data.data.authorization_url });
    } catch (error) { res.status(500).json({ error: "Failed to initialize payment." }); }
});

app.get('/verify-payment', async (req, res) => {
    const { reference, email } = req.query;
    if (!reference) return res.redirect('/?error=missing_reference');
    try {
        const response = await fetch(`https://api.paystack.co/transaction/verify/${reference}`, {
            method: 'GET', headers: { Authorization: `Bearer ${PAYSTACK_SECRET}` }
        });
        const data = await response.json();
        if (data.status && data.data.status === 'success') {
            await User.findOneAndUpdate({ email }, { isPremium: true, validUntil: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) }, { upsert: true });
            res.redirect(`/?premium=success`);
        } else { res.redirect('/?error=payment_failed'); }
    } catch (error) { res.redirect('/?error=verification_error'); }
});

// ==========================================
// 5. CUSTOM AI ENGINE (Form + Odds Analysis)
// ==========================================

// FIXED: Safe Fetch for SportyBet Upcoming Events
async function fetchUpcomingEvents(sportId) {
    try {
        const timestamp = Date.now();
        // Added marketId=1 and productId=3
        const url = `https://www.sportybet.com/api/ng/factsCenter/pcUpcomingEvents?sportId=${sportId}&marketId=1&productId=3&pageSize=50&pageNum=1&order=0&_t=${timestamp}`;
        
        const res = await fetch(url, { headers: HEADERS });
        const text = await res.text();

        try {
            const json = JSON.parse(text);
            // FIXED: Check for tournaments structure
            if (json.data && json.data.tournaments && json.data.tournaments.length > 0) {
                // Flatten all events from all tournaments
                let allEvents = [];
                json.data.tournaments.forEach(t => {
                    if (t.events) allEvents = allEvents.concat(t.events);
                });
                if (allEvents.length > 0) return allEvents;
            }
        } catch (e) {
            console.log("SportyBet blocked the request or returned invalid JSON.");
        }
        return null;
    } catch (e) {
        return null;
    }
}

// Safe Fetch for Team Form
async function getTeamForm(teamName) {
    try {
        const searchUrl = `https://www.thesportsdb.com/api/v1/json/${SPORTS_DB_KEY}/searchteams.php?t=${encodeURIComponent(teamName)}`;
        const searchRes = await fetch(searchUrl);
        const searchData = await searchRes.json();
        
        if (!searchData.teams || searchData.teams.length === 0) return { score: 0, formString: "N/A" };
        
        const teamId = searchData.teams[0].idTeam;
        const formUrl = `https://www.thesportsdb.com/api/v1/json/${SPORTS_DB_KEY}/eventslast.php?id=${teamId}`;
        const formRes = await fetch(formUrl);
        const formData = await formRes.json();
        
        if (!formData.results) return { score: 0, formString: "N/A" };

        let score = 0;
        let formString = [];
        
        formData.results.forEach(match => {
            const isHome = match.strHomeTeam === teamName;
            const homeScore = parseInt(match.intHomeScore);
            const awayScore = parseInt(match.intAwayScore);
            
            if (isNaN(homeScore) || isNaN(awayScore)) return;
            
            let result = 'D';
            if (isHome) {
                if (homeScore > awayScore) { result = 'W'; score += 3; }
                else if (homeScore < awayScore) { result = 'L'; }
            } else {
                if (awayScore > homeScore) { result = 'W'; score += 3; }
                else if (awayScore < homeScore) { result = 'L'; }
            }
            if (result === 'D') score += 1;
            formString.push(result);
        });

        return { score, formString: formString.join('-') };
    } catch (e) {
        return { score: 0, formString: "N/A" };
    }
}

app.post('/api/ai-autonomous-bet', authenticateToken, async (req, res) => {
    try {
        const { userPrompt } = req.body;
        const userEmail = req.user.email;
        const user = await User.findOne({ email: userEmail });

        if (!user || !user.isPremium) return res.status(403).json({ error: "Premium required." });
        if (!userPrompt) return res.status(400).json({ error: "Please tell the AI what to do." });

        const prompt = userPrompt.toLowerCase();
        const isBasketball = prompt.includes('basketball');
        const sportId = isBasketball ? 'sr:sport:2' : 'sr:sport:1';

        // 1. Fetch Live Upcoming Matches safely
        const rawEvents = await fetchUpcomingEvents(sportId);
        
        if (!rawEvents || rawEvents.length === 0) {
            return res.status(400).json({ error: "Could not fetch live matches. SportyBet might be blocking the request. Please try again later." });
        }

        let validSelections = [];

        // 2. Filter Markets & Fetch Form
        for (const event of rawEvents) {
            if (!event.markets) continue;

            let foundMarket = false;
            for (const market of event.markets) {
                const marketName = (market.desc || market.name || "").toLowerCase();
                
                // Market Filters based on Prompt
                if (prompt.includes('first half') && !marketName.includes('1st half') && !marketName.includes('first half')) continue;
                if (prompt.includes('second half') && !marketName.includes('2nd half') && !marketName.includes('second half')) continue;

                for (const outcome of market.outcomes) {
                    const outcomeName = (outcome.desc || "").toLowerCase();
                    if (prompt.includes('over') && !outcomeName.includes('over')) continue;
                    if (prompt.includes('under') && !outcomeName.includes('under')) continue;
                    if (prompt.includes('draw') && !outcomeName.includes('draw')) continue;

                    // CRITICAL THINKING: Get Form Data
                    const homeForm = await getTeamForm(event.homeTeamName);
                    const awayForm = await getTeamForm(event.awayTeamName);

                    let formDifference = homeForm.score - awayForm.score;
                    if (!isBasketball) formDifference += 2; // Home advantage

                    let oddsValue = parseFloat(outcome.odds);

                    validSelections.push({
                        eventId: event.eventId,
                        match: `${event.homeTeamName} (${homeForm.formString}) vs ${event.awayTeamName} (${awayForm.formString})`,
                        marketId: String(market.id),
                        outcomeId: String(outcome.id),
                        specifier: market.specifier || undefined,
                        odds: oddsValue,
                        formDiff: formDifference,
                        homeFormScore: homeForm.score,
                        awayFormScore: awayForm.score
                    });
                    
                    foundMarket = true;
                    break; // Move to next event
                }
                if (foundMarket) break;
            }
        }

        if (validSelections.length < 2) {
            return res.status(400).json({ error: `Not enough active games found matching: "${userPrompt}".` });
        }

        // 3. Sort by Form (Critical Thinking), NOT just Odds
        validSelections.sort((a, b) => b.formDiff - a.formDiff);

        // 4. Pick the requested number of games
        let requestedGames = 5;
        const matchNum = prompt.match(/\d+/);
        if (matchNum) requestedGames = parseInt(matchNum[0]);

        const finalSelection = validSelections.slice(0, requestedGames);

        // 5. Generate Code
        const generated = await tryBookGroup(finalSelection, finalSelection, true, new Set());

        if (!generated.success) {
            return res.status(400).json({ error: "SportyBet rejected the AI's combination. (Games might have kicked off)." });
        }

        // 6. Generate Reasoning
        const reasoning = finalSelection.map(m => ({
            match: m.match,
            explanation: `Picked at odds ${m.odds}. Home Form Score: ${m.homeFormScore}, Away Form Score: ${m.awayFormScore}. The AI selected this because the team's recent form and momentum are significantly stronger.`
        }));

        res.json({ 
            reasoning: reasoning,
            code: generated.newCode,
            url: generated.url,
            odds: generated.odds
        });

    } catch (e) {
        console.error("AI Engine Error:", e);
        res.status(500).json({ error: "Analysis failed. Please try again." });
    }
});

// ==========================================
// 6. SPORTYBET LOGIC & HELPERS
// ==========================================
function formatSelectionsForSportyBet(group) {
    return group.map(g => {
        const sel = { eventId: g.eventId, marketId: g.marketId, outcomeId: g.outcomeId };
        if (g.specifier && g.specifier.trim() !== '') sel.specifier = g.specifier;
        return sel;
    });
}

async function fetchMatches(code) {
    const readRes = await fetch(`${BASE}/api/ng/orders/share/${code}?t=${Date.now()}`, { headers: HEADERS });
    const json = await readRes.json();
    if (!json || !json.data) return null;
    let allMatches = json.data.outcomes || (json.data.ticket && json.data.ticket.selections) || [];
    return allMatches.map(m => {
        let marketId = "1", outcomeId = "1", specifier = undefined, odds = 0;
        if (m.markets && m.markets.length > 0) {
            const market = m.markets[0];
            marketId = String(market.id); specifier = market.specifier;
            if (market.outcomes && market.outcomes.length > 0) {
                outcomeId = String(market.outcomes[0].id); odds = parseFloat(market.outcomes[0].odds);
            }
        } else {
            marketId = String(m.marketId || "1"); outcomeId = String(m.outcomeId || "1"); specifier = m.specifier; odds = parseFloat(m.odds || 0);
        }
        return { eventId: m.eventId, marketId, outcomeId, specifier, odds };
    });
}

async function tryBookGroup(initialGroup, fullPool, isStrict, usedIds) {
    let currentGroup = [...initialGroup];
    let attempts = 0;
    let deadEventIds = new Set();
    while (currentGroup.length > 0 && attempts < 15) {
        attempts++;
        const formattedSelections = formatSelectionsForSportyBet(currentGroup);
        try {
            const payload = { products: [1], source: "web", acceptOddsChanges: true, stake: 10, orderType: 2, selections: formattedSelections };
            const bookRes = await fetch(`${BASE}/api/ng/orders/share`, { method: 'POST', headers: HEADERS, body: JSON.stringify(payload) });
            const bookData = await bookRes.json();
            const generatedCode = bookData.data && bookData.data.shareCode;
            if (bookData && bookData.bizCode === 10000 && generatedCode) {
                let computedOdds = 1;
                currentGroup.forEach(g => { if (g.odds > 0) computedOdds *= g.odds; });
                return { success: true, newCode: generatedCode, url: `http://www.sportybet.com/ng/?shareCode=${generatedCode}`, odds: computedOdds.toFixed(2) };
            } 
            if (bookData && bookData.data && bookData.data.unavailableOutcomes) {
                const badEventId = bookData.data.unavailableOutcomes[0].eventId;
                deadEventIds.add(badEventId);
                currentGroup = currentGroup.filter(m => m.eventId !== badEventId);
                for (const m of fullPool) {
                    if (currentGroup.length >= initialGroup.length) break;
                    if (!deadEventIds.has(m.eventId) && !currentGroup.find(x => x.eventId === m.eventId)) {
                        if (isStrict && usedIds.has(m.eventId)) continue;
                        currentGroup.push(m); if (isStrict) usedIds.add(m.eventId);
                    }
                }
            } else { return { success: false }; }
        } catch (err) { return { success: false }; }
        await new Promise(r => setTimeout(r, 2500));
    }
    return { success: false };
}

async function checkLimit(email) {
    const user = await User.findOne({ email });
    if (user && user.isPremium && user.validUntil > new Date()) return { allowed: true, isPremium: true };
    const now = new Date();
    const oneWeekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    if (!user) return { allowed: false, error: "User not found." };
    if (!user.lastSplitDate || user.lastSplitDate < oneWeekAgo) {
        user.splitCount = 1; user.lastSplitDate = now; await user.save();
        return { allowed: true, isPremium: false, remaining: 1 };
    }
    if (user.splitCount >= 2) return { allowed: false, error: "Free limit reached (2 splits/week). Subscribe to Premium." };
    user.splitCount += 1; user.lastSplitDate = now; await user.save();
    return { allowed: true, isPremium: false, remaining: 0 };
}

app.post('/api/split', authenticateToken, async (req, res) => {
    try {
        const { originalCode, groupSize, maxGroups } = req.body;
        const limitStatus = await checkLimit(req.user.email);
        if (!limitStatus.allowed) return res.status(403).json({ error: limitStatus.error });
        const matches = await fetchMatches(originalCode);
        if (!matches || matches.length < groupSize) return res.status(400).json({ error: "Invalid code or not enough matches." });
        const generated = [];
        let availablePool = [...matches].sort(() => Math.random() - 0.5); 
        let globalUsedIds = new Set();
        for (let i = 0; i < maxGroups; i++) {
            let initialGroup = [];
            for (let m of availablePool) {
                if (!globalUsedIds.has(m.eventId)) { initialGroup.push(m); globalUsedIds.add(m.eventId); }
                if (initialGroup.length === groupSize) break;
            }
            if (initialGroup.length < groupSize) break;
            const result = await tryBookGroup(initialGroup, availablePool, true, globalUsedIds);
            if (result.success) generated.push(result);
        }
        if (generated.length === 0) return res.status(400).json({ error: "SportyBet rejected all groups." });
        res.json({ codes: generated });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/shuffle', authenticateToken, async (req, res) => {
    try {
        const { originalCode, groupSize, maxGroups } = req.body;
        const limitStatus = await checkLimit(req.user.email);
        if (!limitStatus.allowed) return res.status(403).json({ error: limitStatus.error });
        const matches = await fetchMatches(originalCode);
        if (!matches || matches.length < groupSize) return res.status(400).json({ error: "Invalid code or not enough matches." });
        const generated = [];
        for (let i = 0; i < maxGroups; i++) {
            const shuffledPool = [...matches].sort(() => Math.random() - 0.5);
            const initialGroup = shuffledPool.slice(0, groupSize);
            const result = await tryBookGroup(initialGroup, shuffledPool, false, new Set());
            if (result.success) generated.push(result);
        }
        if (generated.length === 0) return res.status(400).json({ error: "SportyBet rejected all groups." });
        res.json({ codes: generated });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

const PORT = process.env.PORT || 9000;
app.listen(PORT, '0.0.0.0', () => { console.log(`Server running on port ${PORT}`); });