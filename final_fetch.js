const express = require('express');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const axios = require('axios');
const { GoogleGenerativeAI } = require("@google/generative-ai");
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

// Initialize Gemini
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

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
        if (err) return res.status(403).json({ error: "Session expired. Please login again." });
        req.user = user; next();
    });
}

// ==========================================
// 4. PAYSTACK (Forced Channels)
// ==========================================
app.post('/api/subscribe', authenticateToken, async (req, res) => {
    const email = req.user.email; 
    try {
        const response = await fetch('https://api.paystack.co/transaction/initialize', {
            method: 'POST',
            headers: { Authorization: `Bearer ${PAYSTACK_SECRET}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ 
                email, 
                plan: PLAN_CODE, 
                // Force all possible channels
                channels: ["card", "bank", "ussd", "bank_transfer", "mobile_money", "qr"],
                callback_url: `${BASE_URL}/verify-payment?email=${encodeURIComponent(email)}` 
            })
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
// 5. DEEP FETCH & AI ENGINE (Fetching 1X2 and 1st Half)
// ==========================================
async function fetchAllUpcomingEvents(sportId) {
    let allEvents = [];
    // Fetch both Main Market (1) and 1st Half Market (8)
    const marketIds = [1, 8]; 

    for (const mId of marketIds) {
        for (let page = 1; page <= 2; page++) {
            try {
                const timestamp = Date.now();
                const url = `https://www.sportybet.com/api/ng/factsCenter/pcUpcomingEvents?sportId=${sportId}&marketId=${mId}&productId=3&pageSize=50&pageNum=${page}&order=0&_t=${timestamp}`;
                const response = await axios.get(url, { headers: HEADERS });
                
                if (response.data && response.data.data && response.data.data.tournaments) {
                    response.data.data.tournaments.forEach(t => {
                        if (t.events) allEvents = allEvents.concat(t.events);
                    });
                }
            } catch (e) {
                console.log(`Error fetching market ${mId} page ${page}:`, e.message);
            }
        }
    }
    return allEvents;
}

app.post('/api/ai-autonomous-bet', authenticateToken, async (req, res) => {
    try {
        const { userPrompt } = req.body;
        const user = await User.findOne({ email: req.user.email });
        if (!user || !user.isPremium) return res.status(403).json({ error: "Premium required." });
        if (!userPrompt) return res.status(400).json({ error: "Please tell the AI what to do." });

        const prompt = userPrompt.toLowerCase();
        const isBasketball = prompt.includes('basketball');
        const sportId = isBasketball ? 'sr:sport:2' : 'sr:sport:1';

        const rawEvents = await fetchAllUpcomingEvents(sportId);
        if (!rawEvents || rawEvents.length === 0) {
            return res.status(400).json({ error: "Could not fetch matches. SportyBet might be blocking." });
        }

        // Extract markets
        let availableMarkets = [];
        for (const event of rawEvents) {
            if (!event.markets) continue;
            for (const market of event.markets) {
                for (const outcome of market.outcomes) {
                    availableMarkets.push({
                        eventId: event.eventId,
                        match: `${event.homeTeamName} vs ${event.awayTeamName}`,
                        marketName: market.desc || market.name || "Main",
                        outcomeName: outcome.desc || "Outcome",
                        odds: outcome.odds,
                        marketId: market.id,
                        outcomeId: outcome.id,
                        specifier: market.specifier || null
                    });
                }
            }
        }

        let finalSelection = [];
        let reasoning = [];

        // Try Gemini AI
        try {
            const model = genAI.getGenerativeModel({ 
                model: "gemini-2.0-flash",
                generationConfig: { responseMimeType: "application/json", temperature: 0.1 }
            });
            
            const systemPrompt = `You are an elite sports betting AI. 
            User Request: "${userPrompt}".
            Available Bets JSON: ${JSON.stringify(availableMarkets)}
            
            CRITICAL INSTRUCTIONS:
            1. If the user asks for "First Half Over", you MUST look for marketName "1H Over/Under" or "First Half" and outcome "Over". 
            2. If no "First Half" markets are available in the JSON, you are allowed to fallback to Full Time "Over" markets instead so the user still gets a code.
            3. Use your internal knowledge of the teams to pick the games most likely to go OVER the line.
            4. Select exactly the requested number of games (default 5).
            
            Return JSON:
            {
                "reasoning": [{ "match": "A vs B", "explanation": "Why picked" }],
                "selected": [{ "eventId": "id1", "marketId": "1", "outcomeId": "1", "specifier": null }]
            }`;

            const result = await model.generateContent(systemPrompt);
            let aiText = result.response.text().replace(/```json/g, '').replace(/```/g, '').trim();
            const jsonMatch = aiText.match(/\{[\s\S]*\}/);
            
            if (jsonMatch) {
                const aiData = JSON.parse(jsonMatch[0]);
                if (aiData.selected && aiData.selected.length >= 2) {
                    finalSelection = aiData.selected;
                    reasoning = aiData.reasoning;
                }
            }
        } catch (aiError) {
            console.log("Gemini failed, falling back to Custom Math AI:", aiError.message);
        }

        // Fallback to Custom Math AI if Gemini fails
        if (finalSelection.length < 2) {
            const wantsHalf = prompt.includes('half');
            const wantsOver = prompt.includes('over');
            
            let filtered = availableMarkets.filter(m => {
                const combinedText = `${m.marketName} ${m.outcomeName}`.toLowerCase();
                if (wantsHalf && !combinedText.includes('half')) return false;
                if (wantsOver && !combinedText.includes('over')) return false;
                return true;
            });

            // If strict filter is empty, relax it (fallback to any over)
            if (filtered.length < 2 && wantsOver) {
                filtered = availableMarkets.filter(m => m.outcomeName.toLowerCase().includes('over'));
            }
            if (filtered.length < 2) filtered = availableMarkets;

            filtered.sort((a, b) => parseFloat(a.odds) - parseFloat(b.odds));

            let requestedGames = 5;
            const matchNum = prompt.match(/\d+/);
            if (matchNum) requestedGames = parseInt(matchNum[0]);

            const seen = new Set();
            const unique = [];
            for (const m of filtered) {
                if (!seen.has(m.eventId)) { unique.push(m); seen.add(m.eventId); }
            }

            finalSelection = unique.slice(0, requestedGames).map(m => ({
                eventId: m.eventId, marketId: m.marketId, outcomeId: m.outcomeId, specifier: m.specifier
            }));

            reasoning = unique.slice(0, requestedGames).map(m => ({
                match: m.match,
                explanation: `Custom Math AI Fallback: Strictly matched ${m.marketName} (${m.outcomeName}) at odds ${m.odds}.`
            }));
        }

        if (finalSelection.length < 2) {
            return res.status(400).json({ error: "Not enough active games found matching your prompt." });
        }

        const generated = await tryBookGroup(finalSelection, finalSelection, true, new Set());

        if (!generated.success) {
            return res.status(400).json({ error: "SportyBet rejected the AI's combination. (Matches might be suspended)." });
        }

        res.json({ reasoning, code: generated.newCode, url: generated.url, odds: generated.odds });

    } catch (e) {
        console.error("AI Route Error:", e);
        res.status(500).json({ error: "Analysis failed. Please try again." });
    }
});

// ==========================================
// 6. SPORTYBET BOOKING LOGIC
// ==========================================
function formatSelectionsForSportyBet(group) {
    return group.map(g => {
        const sel = { eventId: g.eventId, marketId: String(g.marketId), outcomeId: String(g.outcomeId) };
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
            if (market.outcomes && market.outcomes.length > 0) { outcomeId = String(market.outcomes[0].id); odds = parseFloat(market.outcomes[0].odds); }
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
            const bookRes = await axios.post(`${BASE}/api/ng/orders/share`, payload, { headers: HEADERS });
            const bookData = bookRes.data;
            const generatedCode = bookData.data && bookData.data.shareCode;
            
            if (bookData && bookData.bizCode === 10000 && generatedCode) {
                let computedOdds = 1;
                currentGroup.forEach(g => {
                    let oddVal = g.odds ? parseFloat(g.odds) : 0;
                    if (oddVal > 0) computedOdds *= oddVal;
                });
                return { success: true, newCode: generatedCode, url: `http://www.sportybet.com/ng/?shareCode=${generatedCode}`, odds: computedOdds > 1 ? computedOdds.toFixed(2) : 'See App' };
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
        } catch (err) { 
            console.log("Booking error:", err.message);
            return { success: false }; 
        }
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
        if (!matches || matches.length < groupSize) return res.status(400).json({ error: "Not enough matches in code." });
        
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
        if (!matches || matches.length < groupSize) return res.status(400).json({ error: "Not enough matches in code." });
        
        const generated = [];
        let matchUsageCount = {}; 
        matches.forEach(m => matchUsageCount[m.eventId] = 0);

        for (let i = 0; i < maxGroups; i++) {
            let poolForThisGroup = [...matches].sort((a, b) => {
                let usageDiff = matchUsageCount[a.eventId] - matchUsageCount[b.eventId];
                if (usageDiff !== 0) return usageDiff; 
                return Math.random() - 0.5; 
            });

            let initialGroup = poolForThisGroup.slice(0, groupSize);
            initialGroup.forEach(m => matchUsageCount[m.eventId]++);

            const result = await tryBookGroup(initialGroup, matches, false, new Set());
            if (result.success) generated.push(result);
        }
        
        if (generated.length === 0) return res.status(400).json({ error: "SportyBet rejected all groups." });
        res.json({ codes: generated });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

const PORT = process.env.PORT || 9000;
app.listen(PORT, '0.0.0.0', () => { console.log(`Server running on port ${PORT}`); });