const express = require("express");
const passport = require('passport');
const session = require("express-session");
const mongoose = require('mongoose');
const axios = require("axios");
const { Strategy: DiscordStrategy } = require('passport-discord');
const fs = require('fs');
const yaml = require('js-yaml');
const path = require("path");
const config = yaml.load(fs.readFileSync("config.yml", 'utf8'));

const app = express();
const webport = config.discord.webport || 3000;

mongoose.connect(config.MongoURI, {
  useNewUrlParser: true,
  useUnifiedTopology: true
}).then(() => console.log("MongoDB connected"))
  .catch(err => console.log("MongoDB connection error:", err));

const License = require("./models/License");

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(session({
  secret: config.session.secret,
  resave: config.session.resave,
  saveUninitialized: config.session.saveUninitialized
}));
app.use(passport.initialize());
app.use(passport.session());
app.set("view engine", 'ejs');
app.set('views', path.join(__dirname, "views"));

passport.use(new DiscordStrategy({
  clientID: config.discord.clientID,
  clientSecret: config.discord.clientSecret,
  callbackURL: config.discord.callbackURL,
  scope: config.discord.scope
}, async (accessToken, refreshToken, profile, done) => {
  try {
    // Get user's roles from Discord API
    const guildId = config.discord.guildId; // Add this to your config
    if (guildId) {
      const response = await axios.get(`https://discord.com/api/v10/guilds/${guildId}/members/${profile.id}`, {
        headers: {
          'Authorization': `Bot ${config.discord.botToken}` // Add bot token to config
        }
      });
      profile.roles = response.data.roles;
    }
    return done(null, profile);
  } catch (error) {
    console.error('Error fetching user roles:', error);
    return done(null, profile);
  }
}));

passport.serializeUser((user, done) => done(null, user));
passport.deserializeUser((obj, done) => done(null, obj));

// Middleware to check if user is admin
function isAdmin(user) {
  return user && user.roles && user.roles.includes(config.webadmin);
}

function requireAdmin(req, res, next) {
  if (!req.isAuthenticated() || !isAdmin(req.user)) {
    return res.status(403).send('Access denied. Admin privileges required.');
  }
  next();
}

// Generate license key function
function generateLicenseKey() {
  let key = '';
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) {
      key += "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789".charAt(Math.floor(Math.random() * 36));
    }
    if (i < 3) key += '-';
  }
  return key;
}

// Main dashboard route
app.get('/', async (req, res) => {
  if (req.isAuthenticated()) {
    try {
      const licenses = await License.find({ discordUserID: req.user.id });
      const userIsAdmin = isAdmin(req.user);
      
      return res.render("index", {
        user: req.user,
        licenses,
        isAdmin: userIsAdmin,
        logoUrl: config.logoUrl,
        webName: config.webName
      });
    } catch (error) {
      console.log("Error fetching licenses:", error);
      res.render("index", {
        user: req.user,
        licenses: [],
        isAdmin: false,
        logoUrl: config.logoUrl,
        webName: config.webName
      });
    }
  }
  res.redirect("/login");
});

// Admin dashboard route
app.get("/admin", requireAdmin, async (req, res) => {
  try {
    // Get all licenses
    const allLicenses = await License.find({}).sort({ createdAt: -1 });
    
    // Get recent activity (last 10 licenses)
    const recentActivity = await License.find({})
      .sort({ updatedAt: -1 })
      .limit(10);
    
    // Calculate statistics
    const totalLicenses = allLicenses.length;
    const totalUsers = [...new Set(allLicenses.map(l => l.discordUserID))].length;
    const totalRequests = allLicenses.reduce((sum, l) => sum + (l.totalRequests || 0), 0);
    
    // Count licenses expiring in next 7 days
    const nextWeek = new Date();
    nextWeek.setDate(nextWeek.getDate() + 7);
    const expiringSoon = allLicenses.filter(l => 
      l.expiresAt && 
      new Date(l.expiresAt) > new Date() && 
      new Date(l.expiresAt) <= nextWeek
    ).length;
    
    // Get user statistics
    const userStats = await License.aggregate([
      {
        $group: {
          _id: '$discordUserID',
          licenseCount: { $sum: 1 },
          totalRequests: { $sum: '$totalRequests' },
          lastActivity: { $max: '$updatedAt' }
        }
      },
      { $sort: { licenseCount: -1 } }
    ]);
    
    const stats = {
      totalLicenses,
      totalUsers,
      expiringSoon,
      totalRequests
    };
    
    res.render("admin", {
      user: req.user,
      allLicenses,
      recentActivity,
      stats,
      userStats,
      logoUrl: config.logoUrl,
      webName: config.webName
    });
    
  } catch (error) {
    console.error("Error fetching admin data:", error);
    res.status(500).send("Error loading admin dashboard");
  }
});

// Admin API routes
app.post("/admin/create-license", requireAdmin, async (req, res) => {
  try {
    const { productName, discordUserID, builtbybitUserID, expiresAt, assignedRole } = req.body;
    
    if (!productName || !discordUserID) {
      return res.status(400).json({ error: "Product name and Discord User ID are required" });
    }
    
    const newLicense = new License({
      licenseKey: generateLicenseKey(),
      productName,
      discordUserID,
      builtbybitUserID: builtbybitUserID || null,
      createdby: req.user.username,
      createdAt: new Date(),
      updatedAt: new Date(),
      ipList: [],
      hwidList: [],
      totalRequests: 0,
      latestIP: '',
      latestHWID: '',
      expiresAt: expiresAt ? new Date(expiresAt) : null,
      assignedRole: assignedRole || null
    });
    
    await newLicense.save();
    res.json({ success: true, license: newLicense });
    
  } catch (error) {
    console.error("Error creating license:", error);
    res.status(500).json({ error: "Failed to create license" });
  }
});

app.post("/admin/delete-license", requireAdmin, async (req, res) => {
  try {
    const { licenseId } = req.body;
    
    if (!licenseId) {
      return res.status(400).json({ error: "License ID is required" });
    }
    
    const deletedLicense = await License.findByIdAndDelete(licenseId);
    
    if (!deletedLicense) {
      return res.status(404).json({ error: "License not found" });
    }
    
    res.json({ success: true, message: "License deleted successfully" });
    
  } catch (error) {
    console.error("Error deleting license:", error);
    res.status(500).json({ error: "Failed to delete license" });
  }
});

app.post("/admin/update-license", requireAdmin, async (req, res) => {
  try {
    const { licenseId, productName, discordUserID, expiresAt, assignedRole } = req.body;
    
    if (!licenseId) {
      return res.status(400).json({ error: "License ID is required" });
    }
    
    const updateData = {
      updatedAt: new Date()
    };
    
    if (productName) updateData.productName = productName;
    if (discordUserID) updateData.discordUserID = discordUserID;
    if (expiresAt) updateData.expiresAt = new Date(expiresAt);
    if (assignedRole) updateData.assignedRole = assignedRole;
    
    const updatedLicense = await License.findByIdAndUpdate(
      licenseId,
      updateData,
      { new: true }
    );
    
    if (!updatedLicense) {
      return res.status(404).json({ error: "License not found" });
    }
    
    res.json({ success: true, license: updatedLicense });
    
  } catch (error) {
    console.error("Error updating license:", error);
    res.status(500).json({ error: "Failed to update license" });
  }
});

app.get("/admin/user/:userId", requireAdmin, async (req, res) => {
  try {
    const { userId } = req.params;
    const userLicenses = await License.find({ discordUserID: userId });
    
    res.json({ 
      success: true, 
      licenses: userLicenses,
      totalRequests: userLicenses.reduce((sum, l) => sum + (l.totalRequests || 0), 0)
    });
    
  } catch (error) {
    console.error("Error fetching user data:", error);
    res.status(500).json({ error: "Failed to fetch user data" });
  }
});

app.get("/admin/stats", requireAdmin, async (req, res) => {
  try {
    const licenses = await License.find({});
    
    // Daily stats for the last 30 days
    const dailyStats = [];
    for (let i = 29; i >= 0; i--) {
      const date = new Date();
      date.setDate(date.getDate() - i);
      const dayStart = new Date(date.setHours(0, 0, 0, 0));
      const dayEnd = new Date(date.setHours(23, 59, 59, 999));
      
      const dayLicenses = licenses.filter(l => 
        new Date(l.createdAt) >= dayStart && new Date(l.createdAt) <= dayEnd
      ).length;
      
      dailyStats.push({
        date: dayStart.toISOString().split('T')[0],
        licenses: dayLicenses
      });
    }
    
    res.json({ success: true, dailyStats });
    
  } catch (error) {
    console.error("Error fetching stats:", error);
    res.status(500).json({ error: "Failed to fetch statistics" });
  }
});

// Existing routes
app.get("/login", (req, res) => {
  if (req.isAuthenticated()) {
    return res.redirect('/');
  }
  res.render("login", {
    logoUrl: config.logoUrl,
    webName: config.webName
  });
});

app.get("/auth/discord", passport.authenticate('discord'));

app.get("/auth/discord/callback", passport.authenticate("discord", {
  failureRedirect: '/login'
}), (req, res) => {
  // Redirect to admin panel if user is admin
  if (isAdmin(req.user)) {
    res.redirect('/admin');
  } else {
    res.redirect('/');
  }
});

app.get("/logout", (req, res) => {
  req.logout(() => {
    res.redirect("/login");
  });
});

// User license reset (existing functionality)
app.post("/reset-license", async (req, res) => {
  try {
    const { licenseId } = req.body;
    
    if (!req.isAuthenticated()) {
      return res.redirect("/login");
    }
    
    const license = await License.findById(licenseId);
    
    if (!license) {
      return res.status(404).send("License not found");
    }
    
    // Check if user owns the license or is admin
    if (license.discordUserID !== req.user.id && !isAdmin(req.user)) {
      return res.status(403).send("Access denied");
    }
    
    // Reset license data
    license.licenseKey = generateLicenseKey();
    license.latestHWID = '';
    license.latestIP = '';
    license.hwidList = [];
    license.ipList = [];
    license.totalRequests = 0;
    license.updatedAt = new Date();
    
    await license.save();
    
    // Redirect back to appropriate dashboard
    if (isAdmin(req.user) && req.get('Referer')?.includes('/admin')) {
      res.redirect('/admin');
    } else {
      res.redirect('/');
    }
    
  } catch (error) {
    console.error("Error resetting license:", error);
    res.status(500).send("Server error");
  }
});

// API endpoint for license verification (for your applications)
app.get("/api/verify/:licenseKey", async (req, res) => {
  try {
    const { licenseKey } = req.params;
    const { ip, hwid } = req.query;
    
    const license = await License.findOne({ licenseKey });
    
    if (!license) {
      return res.status(404).json({ 
        valid: false, 
        message: "License not found" 
      });
    }
    
    // Check if license is expired
    if (license.expiresAt && new Date(license.expiresAt) < new Date()) {
      return res.status(403).json({ 
        valid: false, 
        message: "License expired" 
      });
    }
    
    // Update usage statistics
    license.totalRequests = (license.totalRequests || 0) + 1;
    license.updatedAt = new Date();
    
    if (ip) {
      license.latestIP = ip;
      if (!license.ipList.some(item => item.ip === ip)) {
        license.ipList.push({ ip, createdAt: new Date() });
      }
    }
    
    if (hwid) {
      license.latestHWID = hwid;
      if (!license.hwidList.some(item => item.hwid === hwid)) {
        license.hwidList.push({ hwid, createdAt: new Date() });
      }
    }
    
    await license.save();
    
    res.json({
      valid: true,
      productName: license.productName,
      expiresAt: license.expiresAt,
      assignedRole: license.assignedRole,
      message: "License verified successfully"
    });
    
  } catch (error) {
    console.error("Error verifying license:", error);
    res.status(500).json({ 
      valid: false, 
      message: "Server error" 
    });
  }
});

// Health check endpoint
app.get("/health", (req, res) => {
  res.json({ 
    status: "OK", 
    timestamp: new Date().toISOString(),
    version: "2.0.0"
  });
});

// Error handling middleware
app.use((err, req, res, next) => {
  console.error("Unhandled error:", err);
  res.status(500).send("Internal Server Error");
});

// 404 handler
app.use((req, res) => {
  res.status(404).send("Page not found");
});

app.listen(webport, () => {
  console.log("===========================");
  console.log(`Server is running on http://localhost:${webport}`);
  console.log(`Admin panel: http://localhost:${webport}/admin`);
  console.log(`API endpoint: http://localhost:${webport}/api/verify/{license-key}`);
  console.log("Made by FcZavian - Enhanced by Claude");
  console.log("===========================");
});