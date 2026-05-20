const express = require('express');
const mongoose = require('mongoose');
const nodemailer = require('nodemailer');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const QRCode = require('qrcode');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const csv = require('csv-parser');
const pdf = require('pdf-parse');
const mammoth = require('mammoth');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;

// --- Middleware ---
app.use(express.json());
app.use(cors());
app.use(express.static(path.join(__dirname, './')));

const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir);
}
const upload = multer({ dest: 'uploads/' });

// --- Database Models ---
const UserSchema = new mongoose.Schema({
    name: { type: String, required: true },
    email: { type: String, unique: true, required: true },
    enrollmentNo: { type: String, sparse: true }, 
    password: { type: String, required: true },
    otp: String,
    otpExpires: Date,
    isVerified: { type: Boolean, default: false }
});

const TestSchema = new mongoose.Schema({
    creatorEmail: String,
    topic: String,
    isActive: { type: Boolean, default: true },
    questions: [{
        question: String,
        options: [String],
        correctAnswer: String, 
        justification: String
    }],
    responses: [{
        studentName: String,
        studentEmail: String,
        score: Number,
        totalQuestions: Number,
        // UPDATED: Array of strings representing the text of the ticked options in original order
        answers: [String], 
        submittedAt: { type: Date, default: Date.now }
    }],
    qrCode: String,
    createdAt: { type: Date, default: Date.now }
});

const User = mongoose.model('User', UserSchema);
const Test = mongoose.model('Test', TestSchema);

// --- MongoDB Connection ---
mongoose.connect(process.env.MONGO_URI)
    .then(() => console.log("✅ MongoDB Connected"))
    .catch(err => console.error("❌ DB Connection Error:", err));

// --- Email Helper ---
const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: {
        user: process.env.EMAIL_USER,
        pass: process.env.EMAIL_PASS
    }
});

// --- Helper Functions ---
const shuffleArray = (array) => {
    for (let i = array.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [array[i], array[j]] = [array[j], array[i]];
    }
    return array;
};

// --- Auth Routes ---
app.post('/api/register', async (req, res) => {
    const { name, email, password, enrollmentNo } = req.body;
    try {
        const otp = Math.floor(100000 + Math.random() * 900000).toString();
        const hashedPassword = await bcrypt.hash(password, 10);
        await User.findOneAndUpdate(
            { email },
            { name, email, enrollmentNo, password: hashedPassword, otp, otpExpires: Date.now() + 3600000 },
            { upsert: true, new: true }
        );
        await transporter.sendMail({
            from: process.env.EMAIL_USER,
            to: email,
            subject: "Verification OTP",
            text: `Your verification code is: ${otp}`
        });
        res.status(200).json({ message: "OTP sent to email" });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/verify-otp', async (req, res) => {
    const { email, otp } = req.body;
    try {
        const user = await User.findOne({ email, otp });
        if (!user) return res.status(400).json({ error: "Invalid OTP" });
        user.isVerified = true;
        user.otp = undefined;
        await user.save();
        res.status(200).json({ message: "Verified successfully" });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/login', async (req, res) => {
    const { email, password } = req.body;
    try {
        const user = await User.findOne({ email });
        if (!user || !user.isVerified) return res.status(401).json({ error: "Invalid or unverified account" });
        const isMatch = await bcrypt.compare(password, user.password);
        if (!isMatch) return res.status(401).json({ error: "Invalid credentials" });
        const token = jwt.sign({ id: user._id }, process.env.JWT_SECRET || 'secret');
        res.json({ token, user: { name: user.name, email: user.email, enrollmentNo: user.enrollmentNo } });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// --- File Extraction Logic ---
app.post('/api/extract-file', upload.single('questionFile'), async (req, res) => {
    if (!req.file) return res.status(400).json({ error: "No file uploaded" });
    const filePath = req.file.path;
    const extension = path.extname(req.file.originalname).toLowerCase();

    try {
        if (extension === '.csv') {
            const results = [];
            fs.createReadStream(filePath)
                .pipe(csv())
                .on('data', (data) => {
                    results.push({
                        question: data.question || data.Question || "",
                        options: [
                            data.opt1 || data.option1 || "", 
                            data.opt2 || data.option2 || "", 
                            data.opt3 || data.option3 || "", 
                            data.opt4 || data.option4 || ""
                        ],
                        correctAnswer: data.correctAnswer || data.answer || data.CorrectAnswer || "",
                        justification: data.justification || data.explanation || "Extracted from CSV"
                    });
                })
                .on('end', () => {
                    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
                    res.json(results);
                });
            return;
        } 

        let text = "";
        if (extension === '.pdf') {
            const dataBuffer = fs.readFileSync(filePath);
            const data = await pdf(dataBuffer);
            text = data.text;
        } else if (extension === '.docx') {
            const result = await mammoth.extractRawText({ path: filePath });
            text = result.value;
        }

        const lines = text.split('\n').filter(l => l.trim().length > 0);
        const extractedQuestions = lines.map(line => ({
            question: line.trim(),
            options: ["", "", "", ""],
            correctAnswer: "",
            justification: "Extracted from document"
        }));

        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
        res.json(extractedQuestions);
    } catch (err) {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
        res.status(500).json({ error: "Extraction failed: " + err.message });
    }
});

// --- Test Management ---
app.post('/api/save-test', async (req, res) => {
    const { email, topic, questions } = req.body;
    try {
        const testId = new mongoose.Types.ObjectId();
        const solveUrl = `http://localhost:${PORT}/solve-test.html?id=${testId}`;
        const qrCodeUrl = await QRCode.toDataURL(solveUrl);

        const newTest = new Test({
            _id: testId,
            creatorEmail: email,
            topic,
            questions,
            qrCode: qrCodeUrl
        });

        await newTest.save();
        res.json({ qrCode: qrCodeUrl, testId });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// CRITICAL: This shuffling is fine, but solve-test.html MUST use 
// originalIndex mapping to send answers back in the database order.
app.get('/api/get-test/:id', async (req, res) => {
    try {
        const test = await Test.findById(req.params.id).lean();
        if (!test) return res.status(404).json({ error: "Test not found" });
        if (!test.isActive) return res.status(403).json({ error: "This test is deactivated." });

        // Shuffle logic for student view
        test.questions = shuffleArray(test.questions).map(q => {
            q.options = shuffleArray([...q.options]);
            return q;
        });

        res.json(test);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// --- Student Submission ---
app.post('/api/submit-test', async (req, res) => {
    const { testId, studentName, studentEmail, score, totalQuestions, answers } = req.body;
    try {
        const test = await Test.findById(testId);
        if (!test) return res.status(404).json({ error: "Test not found" });

        // Update: push the complete response including the array of string answers
        test.responses.push({ 
            studentName, 
            studentEmail, 
            score, 
            totalQuestions, 
            answers //
        });
        
        await test.save();
        res.json({ success: true, message: "Result saved!" });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// --- Teacher Dashboard Routes ---
app.get('/api/test-history/:email', async (req, res) => {
    try {
        const tests = await Test.find({ creatorEmail: req.params.email }).sort({ createdAt: -1 });
        res.json(tests);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/test-responses/:testId', async (req, res) => {
    try {
        const test = await Test.findById(req.params.testId); 
        if (!test) return res.status(404).json({ error: "Test not found" });

        res.json({
            topic: test.topic,
            questions: test.questions,
            responses: test.responses, // Includes the answers array for dashboard.html review
            isActive: test.isActive
        });
    } catch (err) {
        console.error("Fetch Responses Error:", err);
        res.status(500).json({ error: "Internal Server Error" });
    }
});

app.post('/api/toggle-test-status', async (req, res) => {
    const { testId, status } = req.body;
    try {
        await Test.findByIdAndUpdate(testId, { isActive: status });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// --- Password Reset Routes ---
app.post('/api/forgot-password', async (req, res) => {
    const { email } = req.body;
    try {
        const user = await User.findOne({ email });
        if (!user) return res.status(404).json({ error: "No account found." });

        const otp = Math.floor(100000 + Math.random() * 900000).toString();
        user.otp = otp;
        user.otpExpires = Date.now() + 900000; 
        await user.save();

        await transporter.sendMail({
            from: process.env.EMAIL_USER,
            to: email,
            subject: "Password Reset Code",
            text: `Your password reset code is: ${otp}`
        });

        res.status(200).json({ message: "Reset OTP sent" });
    } catch (err) {
        res.status(500).json({ error: "Failed to send email." });
    }
});

app.post('/api/reset-password', async (req, res) => {
    const { email, otp, newPassword } = req.body;
    try {
        const user = await User.findOne({ email, otp, otpExpires: { $gt: Date.now() } });
        if (!user) return res.status(400).json({ error: "Invalid or expired OTP." });

        user.password = await bcrypt.hash(newPassword, 10);
        user.otp = undefined;
        user.otpExpires = undefined;
        await user.save();

        res.status(200).json({ message: "Password updated!" });
    } catch (err) {
        res.status(500).json({ error: "An error occurred." });
    }
});

app.listen(PORT, () => console.log(`🚀 Server running on http://localhost:${PORT}`));