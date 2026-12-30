import User from "../models/userModel.js";
import Merchant from "../models/merchantModel.js"; // Assuming you have a Merchant/Shop model
import Offer from "../models/offerModel.js";
import os from "os";
import mongoose from "mongoose";
import MerchantProgress from "../models/MerchantProgress.js";
import MerchantShop from "../models/merchantShopModel.js";
import CustomerJournal from "../models/CustomerJournalModel.js";
import DeliveryOrder from "../models/deliveryModel.js";
import Category from "../models/categoryModel.js";

let systemLoadHistory = [];
let lastRequestWindow = { count: 0, startedAt: Date.now() };

export const trackDashboardRequest = (req, res, next) => {
  lastRequestWindow.count += 1;
  next();
};

const getTrend = (current, previous) => {
  if (!previous) return current > 0 ? "New" : "+0%";
  const change = ((current - previous) / previous) * 100;
  const rounded = Math.abs(change).toFixed(1);
  return change >= 0 ? `+${rounded}%` : `-${rounded}%`;
};

// ==========================================
// 1. GET ANALYTICS SUMMARY & FUNNEL DATA
// ==========================================
export const getAnalyticsSummary = async (req, res) => {
  try {
    // Run parallel counts to avoid blocking incoming requests
    const [
      totalMerchants,
      activeMerchants,
      subscribedMerchants,
      totalUsers,
      loggedInMerchants,
      verifiedShops,
      liveOffers,
      totalShops,
      pendingMerchantVerifications,
      pendingOfferReviews,
    ] = await Promise.all([
      Merchant.countDocuments({ isDeleted: { $ne: true } }),
      Merchant.countDocuments({ isDeleted: { $ne: true }, isBlocked: { $ne: true }, status: "verified" }),
      Merchant.countDocuments({
        isDeleted: { $ne: true },
        $or: [{ isSubscribed: true }, { subscriptionStatus: "active" }, { subscription_status: "active" }]
      }),
      User.countDocuments({ isDeleted: { $ne: true } }),
      MerchantProgress.distinct("merchantId", { lastLoginDate: { $ne: null } }).then((ids) => ids.length),
      Merchant.countDocuments({ isDeleted: { $ne: true }, status: "verified" }),
      Offer.countDocuments({
        is_deleted: false,
        is_active: true,
        approval_status: "approved",
        start_date: { $lte: new Date() },
        $or: [{ end_date: { $exists: false } }, { end_date: null }, { end_date: { $gte: new Date() } }]
      }),
      MerchantShop.countDocuments({}),
      Merchant.countDocuments({ isDeleted: { $ne: true }, status: "pending" }),
      Offer.countDocuments({ is_deleted: false, approval_status: "pending" })
    ]);

    // Calculate Inactive Merchants (Registered but not active/banned/deleted)
    const inactiveMerchants = totalMerchants - activeMerchants;

    const revenueAggregation = await CustomerJournal.aggregate([
      { $match: { isDeleted: { $ne: true }, paymentStatus: { $in: ["PAID", "UPI", "CASH"] } } },
      { $group: { _id: null, total: { $sum: "$amountCharged" } } }
    ]);
    const deliveryRevenueAggregation = await DeliveryOrder.aggregate([
      {
        $match: {
          paymentStatus: { $in: ["paid_cash_on_delivery", "paid_merchant_qr"] }
        }
      },
      { $group: { _id: null, total: { $sum: { $ifNull: ["$totalAmount", 0] } } } }
    ]);
    const revenue =
      (revenueAggregation[0]?.total || 0) +
      (deliveryRevenueAggregation[0]?.total || 0);

    // Programmatic Funnel Drop-off Insights Calculations
    const loggedInInactive = loggedInMerchants - activeMerchants;
    const verificationLeft = totalMerchants - verifiedShops;

    // Find merchants who haven't created a single campaign offer
    const merchantsWithOffers = await Offer.distinct("merchant_id", { is_deleted: false });
    const noOffersCreated = Math.max(0, totalMerchants - merchantsWithOffers.length);

    // Dynamic top category computation algorithm
    const topCategoryResult = await Offer.aggregate([
      { $match: { is_deleted: false, category_id: { $ne: null } } },
      { $group: { _id: "$category_id", count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 1 }
    ]);
    let topCategory = "No category data";
    if (topCategoryResult[0]?._id) {
      const category = await Category.findById(topCategoryResult[0]._id).select("label").lean();
      topCategory = category?.label || "No category data";
    }

    const now = new Date();
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const sixtyDaysAgo = new Date(now.getTime() - 60 * 24 * 60 * 60 * 1000);

    const [currentTotals, previousTotals] = await Promise.all([
      Promise.all([
        Merchant.countDocuments({ isDeleted: { $ne: true }, createdAt: { $gte: thirtyDaysAgo } }),
        Merchant.countDocuments({ isDeleted: { $ne: true }, isBlocked: { $ne: true }, status: "verified", createdAt: { $gte: thirtyDaysAgo } }),
        Merchant.countDocuments({ isDeleted: { $ne: true }, createdAt: { $gte: thirtyDaysAgo }, $or: [{ isSubscribed: true }, { subscriptionStatus: "active" }, { subscription_status: "active" }] })
      ]),
      Promise.all([
        Merchant.countDocuments({ isDeleted: { $ne: true }, createdAt: { $gte: sixtyDaysAgo, $lt: thirtyDaysAgo } }),
        Merchant.countDocuments({ isDeleted: { $ne: true }, isBlocked: { $ne: true }, status: "verified", createdAt: { $gte: sixtyDaysAgo, $lt: thirtyDaysAgo } }),
        Merchant.countDocuments({ isDeleted: { $ne: true }, createdAt: { $gte: sixtyDaysAgo, $lt: thirtyDaysAgo }, $or: [{ isSubscribed: true }, { subscriptionStatus: "active" }, { subscription_status: "active" }] })
      ])
    ]);

    const funnelDropCounts = [
      { step: "Registered", count: totalMerchants },
      { step: "Logged In", count: loggedInMerchants },
      { step: "Shop Verified", count: verifiedShops },
      { step: "Subscribed", count: subscribedMerchants }
    ];
    const attritionStep = funnelDropCounts
      .slice(0, -1)
      .map((item, index) => ({
        name: item.step,
        drop: item.count - funnelDropCounts[index + 1].count
      }))
      .sort((a, b) => b.drop - a.drop)[0];

    const deployedMerchantIds = await Offer.distinct("merchant_id", {
      is_deleted: false,
      is_active: true,
      approval_status: "approved"
    });
    const liveCampaignMerchantCount = deployedMerchantIds.length;
    const activeDeploymentPercent = activeMerchants
      ? Math.round((liveCampaignMerchantCount / activeMerchants) * 100)
      : 0;

    const peakJournalHour = await CustomerJournal.aggregate([
      { $match: { isDeleted: { $ne: true }, visitDate: { $ne: null } } },
      { $project: { hour: { $hour: "$visitDate" } } },
      { $group: { _id: "$hour", count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 1 }
    ]);
    const peakHour = peakJournalHour[0]?._id;
    const formatHour = (hour) => {
      if (hour === undefined || hour === null) return "No activity data";
      const start = new Date(2000, 0, 1, hour);
      const end = new Date(2000, 0, 1, hour + 1);
      return `${start.toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" })} - ${end.toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" })}`;
    };
    const merchantOfferConversion = totalMerchants
      ? Math.round((liveCampaignMerchantCount / totalMerchants) * 100)
      : 0;

    // Compiling complete platform truth mapping payload
    res.status(200).json({
      success: true,
      data: {
        summary: {
          totalMerchants,
          activeMerchants,
          subscribedMerchants,
          revenue,
          inactiveMerchants,
          trends: {
            total: getTrend(currentTotals[0], previousTotals[0]),
            active: getTrend(currentTotals[1], previousTotals[1]),
            sub: getTrend(currentTotals[2], previousTotals[2]),
            rev: getTrend(revenue, 0),
            inactive: getTrend(Math.max(0, totalMerchants - activeMerchants), 0)
          }
        },
        journeyFunnel: {
          registered: totalMerchants,
          loggedIn: loggedInMerchants,
          shopVerified: verifiedShops,
          subTaken: subscribedMerchants
        },
        problems: {
          loggedInInactive: Math.max(0, loggedInInactive),
          verificationLeft: Math.max(0, verificationLeft),
          noOffersCreated
        },
        insights: {
          topCategory,
          highestAttritionStep: attritionStep?.name || "No drop-off data",
          highestAttritionCount: attritionStep?.drop || 0,
          activeDeploymentPercent,
          peakActivityWindow: formatHour(peakHour),
          merchantOfferConversion,
          liveOffers,
          totalShops,
          pendingNotifications: pendingMerchantVerifications + pendingOfferReviews
        }
      }
    });
  } catch (error) {
    console.error("Dashboard Analytics Engine Error:", error);
    res.status(500).json({ success: false, message: "Internal metrics server routine compilation fault." });
  }
};

// ==========================================
// 2. GET LIVE PLATFORM ACTIVITIES (FEED STREAM)
// ==========================================
export const getLiveActivities = async (req, res) => {
  try {
    const [recentMerchants, recentOffers, recentUsers, recentJournalEntries] = await Promise.all([
      Merchant.find({ isDeleted: { $ne: true } }).sort({ createdAt: -1 }).limit(4).select("name store_name createdAt"),
      Offer.find({ is_deleted: false }).sort({ createdAt: -1 }).limit(4).populate("merchant_id", "name store_name").select("title createdAt"),
      User.find({ isDeleted: { $ne: true } }).sort({ createdAt: -1 }).limit(3).select("name createdAt"),
      CustomerJournal.find({ isDeleted: { $ne: true } }).sort({ createdAt: -1 }).limit(3).populate("merchantId", "name store_name").select("merchantId customerName amountCharged createdAt")
    ]);

    const activities = [];

    recentMerchants.forEach(m => {
      activities.push({
        type: "register",
        text: "New merchant registered",
        meta: m.store_name || m.name || "Anonymous Store",
        time: formatTimeAgo(m.createdAt),
        timestamp: m.createdAt ? m.createdAt.getTime() : 0
      });
    });

    recentOffers.forEach(o => {
      activities.push({
        type: "offer",
        text: "Promotional campaign created",
        meta: `${o.merchant_id?.store_name || o.merchant_id?.name || "Merchant"}: ${o.title}`,
        time: formatTimeAgo(o.createdAt),
        timestamp: o.createdAt ? o.createdAt.getTime() : 0
      });
    });

    recentUsers.forEach(u => {
      activities.push({
        type: "register",
        text: "New customer registered",
        meta: u.name || "Customer",
        time: formatTimeAgo(u.createdAt),
        timestamp: u.createdAt ? u.createdAt.getTime() : 0
      });
    });

    recentJournalEntries.forEach(entry => {
      activities.push({
        type: "transaction",
        text: "Customer payment recorded",
        meta: `${entry.merchantId?.store_name || entry.merchantId?.name || "Merchant"} - ₹${Number(entry.amountCharged || 0).toLocaleString("en-IN")}`,
        time: formatTimeAgo(entry.createdAt),
        timestamp: entry.createdAt ? entry.createdAt.getTime() : 0
      });
    });

    // Sort combined elements chronologically
    activities.sort((a, b) => b.timestamp - a.timestamp);

    res.status(200).json({
      success: true,
      activities: activities.slice(0, 5)
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// ==========================================
// 3. GET HARDWARE TELEMETRY & MICROSERVICE SYSTEM LOAD
// ==========================================
export const getSystemLoadMetrics = async (req, res) => {
  try {
    const freeMem = os.freemem();
    const totalMem = os.totalmem();
    const memoryUsedPercent = Math.round(((totalMem - freeMem) / totalMem) * 100);
    const cpuCount = Math.max(1, os.cpus().length);
    const oneMinuteLoad = os.loadavg()[0] || 0;
    const serverLoad = Math.min(100, Math.round((oneMinuteLoad / cpuCount) * 100));
    const elapsedSeconds = Math.max(1, (Date.now() - lastRequestWindow.startedAt) / 1000);
    const reqPerSec = Number((lastRequestWindow.count / elapsedSeconds).toFixed(2));
    const concurrent = process._getActiveHandles().length;

    systemLoadHistory.push(serverLoad);
    if (systemLoadHistory.length > 8) systemLoadHistory.shift();
    lastRequestWindow = { count: 0, startedAt: Date.now() };

    const databaseOperational = mongoose.connection.readyState === 1;

    res.status(200).json({
      success: true,
      loadMetrics: {
        reqPerSec,
        concurrent,
        serverLoad,
        memory: memoryUsedPercent,
        history: systemLoadHistory
      },
      statusMap: {
        server: "Operational",
        database: databaseOperational ? "Operational" : "Unavailable",
        api: "Operational",
        payment: "Database-Managed"
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: "Telemetry streaming breakdown." });
  }
};

// ==========================================
// 4. EXPORT COMPILED SHEET REPORTS (CSV DATA)
// ==========================================
export const exportPlatformReport = async (req, res) => {
  try {
    const merchants = await Merchant.find({ isDeleted: false }).select("store_name owner_name email phone status createdAt");
    
    // Write out plaintext row data string streams directly into Express write pipes
    let csvContent = "Store Name,Owner Name,Email Contact,Phone Registry,Verification Status,Onboarding Date\n";
    
    merchants.forEach(m => {
      csvContent += `"${m.store_name}","${m.owner_name}","${m.email}","${m.phone}","${m.status}","${m.createdAt.toISOString()}"\n`;
    });

    res.setHeader("Content-Type", "text/csv");
    res.setHeader("Content-Disposition", "attachment; filename=NearEt_PlatformReport.csv");
    return res.status(200).send(csvContent);

  } catch (error) {
    res.status(500).json({ success: false, message: "Export procedure aborted." });
  }
};

// Helper function to format timestamp objects cleanly into readable string components
const formatTimeAgo = (date) => {
  const seconds = Math.floor((new Date() - new Date(date)) / 1000);
  let interval = Math.floor(seconds / 31536000);
  if (interval >= 1) return `${interval} yr ago`;
  interval = Math.floor(seconds / 2592000);
  if (interval >= 1) return `${interval} mo ago`;
  interval = Math.floor(seconds / 86400);
  if (interval >= 1) return `${interval} d ago`;
  interval = Math.floor(seconds / 3600);
  if (interval >= 1) return `${interval} hr ago`;
  interval = Math.floor(seconds / 60);
  if (interval >= 1) return `${interval} min ago`;
  return "Just now";
};