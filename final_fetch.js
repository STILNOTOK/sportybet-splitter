const express = require('express');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const OpenAI = require('openai');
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
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const SPORTS_DB_KEY = process.env.SPORTS_DB_KEY || '3'; // Free tier key
const API_FOOTBALL_KEY = process.env.API_FOOTBALL_KEY; // Optional

const openai = new OpenAI({ apiKey: OPENAI_API_KEY });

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
// 3. AUTHENTICATION (Keep as is)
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
// 4. PAYSTACK (Keep as is)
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
// 5. NEW: FETCH DAILY MATCHES & FORM (TheSportsDB)
// ==========================================
app.get('/api/daily-matches', authenticateToken, async (req, res) => {
    try {
        const sport = req.query.sport || 'Soccer'; // 'Soccer' or 'Basketball'
        const leagueId = sport === 'Basketball' ? '4387' : '4328'; // Example league IDs

        // 1. Fetch today's fixtures
        const today = new Date().toISOString().split('T')[0];
        const eventsUrl = `https://www.thesportsdb.com/api/v1/json/${SPORTS_DB_KEY}/eventsday.php?d=${today}&s=${sport}`;
        const eventsRes = await fetch(eventsUrl);
        const eventsData = await eventsRes.json();

        if (!eventsData.events) {
            return res.status(400).json({ error: `No ${sport} matches found for today.` });
        }

        // 2. Fetch recent form for each team (last 5 matches)
        const matchesWithForm = [];
        for (const event of eventsData.events.slice(0, 20)) { // Limit to 20 to avoid rate limits
            let homeForm = "N/A", awayForm = "N/A";
            
            try {
                // Get Home Team form
                const homeRes = await fetch(`https://www.thesportsdb.com/api/v1/json/${SPORTS_DB_KEY}/eventslast.php?id=${event.idHomeTeam}`);
                const homeData = await homeRes.json();
                if (homeData.results) {
                    homeForm = homeData.results.map(r => {
                        const isHome = r.strHomeTeam === event.strHomeTeam;
                        const homeScore = parseInt(r.intHomeScore);
                        const awayScore = parseInt(r.intAwayScore);
                        if (isNaN(homeScore) || isNaN(awayScore)) return 'N/A';
                        if (isHome) return homeScore > awayScore ? 'W' : (homeScore < awayScore ? 'L' : 'D');
                        return awayScore > homeScore ? 'W' : (awayScore < homeScore ? 'L' : 'D');
                    }).join(' - ');
                }

                // Get Away Team form
                const awayRes = await fetch(`https://www.thesportsdb.com/api/v1/json/${SPORTS_DB_KEY}/eventslast.php?id=${event.idAwayTeam}`);
                const awayData = await awayRes.json();
                if (awayData.results) {
                    awayForm = awayData.results.map(r => {
                        const isHome = r.strHomeTeam === event.strAwayTeam;
                        const homeScore = parseInt(r.intHomeScore);
                        const awayScore = parseInt(r.intAwayScore);
                        if (isNaN(homeScore) || isNaN(awayScore)) return 'N/A';
                        if (isHome) return homeScore > awayScore ? 'W' : (homeScore < awayScore ? 'L' : 'D');
                        return awayScore > homeScore ? 'W' : (awayScore < homeScore ? 'L' : 'D');
                    }).join(' - ');
                }
            } catch (e) {
                console.log(`Could not fetch form for event ${event.idEvent}`);
            }

            matchesWithForm.push({
                id: event.idEvent,
                match: `${event.strHomeTeam} vs ${event.strAwayTeam}`,
                league: event.strLeague,
                date: event.dateEvent,
                time: event.strTime,
                homeForm: homeForm,
                awayForm: awayForm
            });
        }

        res.json({ matches: matchesWithForm });
    } catch (e) {
        console.error("Fetch Matches Error:", e);
        res.status(500).json({ error: e.message });
    }
});

// ==========================================
// 6. AI BETTING ASSISTANT (With Form Analysis)
// ==========================================
app.post('/api/ai-bet', authenticateToken, async (req, res) => {
    try {
        const { userPrompt, customMatches } = req.body;
        const userEmail = req.user.email;
        const user = await User.findOne({ email: userEmail });

        if (!user || !user.isPremium) {
            return res.status(403).json({ error: "AI Betting Assistant is a Premium feature. Please subscribe." });
        }

        if (!customMatches || customMatches.length === 0) {
            return res.status(400).json({ error: "No matches provided for AI analysis." });
        }

        // Prepare match data for the AI, including form
        const matchData = customMatches.map(m => ({
            match: m.match,
            homeForm: m.homeForm,
            awayForm: m.awayForm
        }));

        const systemPrompt = `You are an elite sports betting analyst. You have been given a list of matches with their recent form (last 5 results).
        User request: "${userPrompt}".
        
        Analyze the form strings (W = Win, D = Draw, L = Loss). Look for teams with strong recent form (e.g., W-W-W-D-W) and avoid teams with poor form.
        Pick the optimal games that match the user's request. Do NOT rely on odds alone. Use the form data to make logical predictions.
        
        You MUST return a valid JSON object with this exact structure:
        {
            "reasoning": [
                { "match": "Team A vs Team B", "explanation": "Why this is a safe pick based on form." }
            ],
            "selectedMatches": [
                { "matchId": "id1" }
            ]
        }`;

        const completion = await openai.chat.completions.create({
            model: "gpt-4o-mini",
            messages: [
                { role: "system", content: systemPrompt },
                { role: "user", content: JSON.stringify(matchData) }
            ],
            response_format: { type: "json_object" },
            temperature: 0.3,
        });

        const aiResponse = JSON.parse(completion.choices[0].message.content);
        
        if (!aiResponse.selectedMatches || aiResponse.selectedMatches.length < 2) {
            return res.status(400).json({ error: "AI could not find a suitable combination." });
        }

        // Since we are using external data, we can't directly book to SportyBet without odds.
        // We return the AI's analysis. You can extend this to map back to SportyBet if needed.
        res.json({ 
            reasoning: aiResponse.reasoning,
            selectedMatches: aiResponse.selectedMatches
        });

    } catch (e) {
        console.error("AI Error:", e);
        res.status(500).json({ error: e.message || "AI analysis failed." });
    }
});

// ==========================================
// 7. MANUAL SPLIT (Keep as is)
// ==========================================
// ... (Include your existing tryBookGroup, fetchMatches, and /api/split routes here) ...

const PORT = process.env.PORT || 9000;
app.listen(PORT, '0.0.0.0', () => { console.log(`Server running on port ${PORT}`); });