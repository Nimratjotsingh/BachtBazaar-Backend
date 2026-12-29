// controllers/offerController.js
import Offer from "../models/offerModel.js";
import CalendarConfig from "../models/calenderConfigModel.js";
import Merchant from '../models/merchantModel.js';
import MerchantShop from '../models/merchantShopModel.js'
import Area from '../models/AreaModel.js';
import mongoose from "mongoose";
import { notifyNearbyUsersForNewOffer } from "../utils/offerNotificationHelper.js";
import { triggerAdminNotification } from "../utils/adminNotificationHelper.js";
import { getIstDayBounds, parseIstStartDate, parseIstEndDate, getIstDateParts } from "../utils/istDateUtils.js";

// Helper to isolate date segments and force UTC Midnight matching your schemas
const normalizeToMidnight = (dateString) => {
  if (!dateString) return null;
  return parseIstStartDate(dateString);
};

// ====================================================================
// --- GET SLOT STATUS BY EXPLICIT OR SHOP LAT/LNG COORDINATES -------
// ====================================================================
// const normalizeToMidnight = (dateString) => {
//   if (!dateString) return null;
//   const cleanDateString = dateString.includes("T") ? dateString.split("T")[0] : dateString;
//   const [year, month, day] = cleanDateString.split("-").map(Number);
//   return new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
// };

export const getMerchantSlotStatus = async (req, res) => {
  try {
    const { lat, lng, date } = req.query;
    const merchantId = req.merchant?._id; 

    if (!date) {
      return res.status(400).json({
        success: false,
        message: "The target calendar placement date parameter is required."
      });
    }

    const targetDate = normalizeToMidnight(date);
    let resolvedLng;
    let resolvedLat;
    let fallbackUsed = false;

    // =========================================================
    // PIPELINE 1: COORDINATES DETECTION & RESOLUTION
    // =========================================================
    if (lat !== undefined && lng !== undefined && lat !== "" && lng !== "") {
      resolvedLat = Number(lat);
      resolvedLng = Number(lng);
    } else {
      // Support both area_id and areaId schema variations
      const shop = await MerchantShop.findOne({ merchantId }).select("center_location location area_id areaId");
      
      if (!shop) {
        return res.status(404).json({
          success: false,
          message: "Coordinates missing from request, and no storefront profile was found for this merchant."
        });
      }

      const shopGeo = shop.center_location || shop.location;
      if (!shopGeo || !shopGeo.coordinates) {
        return res.status(400).json({
          success: false,
          message: "Coordinates missing from request, and your store profile lacks valid GPS metrics."
        });
      }

      [resolvedLng, resolvedLat] = shopGeo.coordinates;
      fallbackUsed = true;
    }

    if (isNaN(resolvedLat) || isNaN(resolvedLng)) {
      return res.status(400).json({
        success: false,
        message: "Provided or fallback geospatial coordinates map fields are invalid numbers."
      });
    }

    // =========================================================
    // PIPELINE 2: GEOMAPPING VIA AGGREGATION
    // =========================================================
    const geoResults = await Area.aggregate([
      {
        $geoNear: {
          near: {
            type: "Point",
            coordinates: [resolvedLng, resolvedLat]
          },
          distanceField: "distance_meters",
          spherical: true,
          query: { is_active: true }
        }
      },
      { $limit: 1 },
      {
        $project: {
          _id: 1,
          name: 1,
          radius_km: 1
        }
      }
    ]);

    const closestArea = geoResults.length > 0 ? geoResults[0] : null;

    if (!closestArea) {
      return res.status(404).json({
        success: false,
        message: "The coordinates do not fall within any operational BachatBazarr geofenced Area boundaries."
      });
    }

    const targetAreaId = closestArea._id;

    // =========================================================
    // PIPELINE 3: ALLOCATION METRICS COMPILATION (SYNCHRONIZED WITH ADMIN)
    // =========================================================
    const fallbackDefaultLimit = 5;

    // Fetch area merchant IDs safely, supporting both area_id and areaId schema fields
    let areaMerchantIds = await MerchantShop.distinct("merchantId", { area_id: targetAreaId });
    if (!areaMerchantIds || areaMerchantIds.length === 0) {
      areaMerchantIds = await MerchantShop.distinct("merchantId", { areaId: targetAreaId });
    }

    // Calendar availability is based on the full IST day.
    const dayBounds = getIstDayBounds(date);
    if (!dayBounds) {
      return res.status(400).json({ success: false, message: "Invalid target calendar date." });
    }
    const dayStart = dayBounds.start;
    const dayEnd = dayBounds.end;

    const [dateRule, totalAreaOffers, merchantSpecificOffers] = await Promise.all([
      CalendarConfig.findOne({ 
        $or: [{ area_id: targetAreaId }, { areaId: targetAreaId }], 
        date: targetDate 
      }).lean(),

      Offer.countDocuments({
        display_type: "calendar",
        start_date: { $gte: dayStart, $lte: dayEnd },
        is_deleted: false,
        is_active: true,
        merchant_id: { $in: areaMerchantIds }
      }),

      Offer.countDocuments({
        display_type: "calendar",
        start_date: { $gte: dayStart, $lte: dayEnd },
        merchant_id: merchantId,
        is_deleted: false,
        is_active: true
      })
    ]);

    const maxAllowedSlots = dateRule ? dateRule.max_allowed_offers : fallbackDefaultLimit;
    const isLockedByAdmin = dateRule ? dateRule.is_locked : false;
    
    // Fallback sync with current_booked_count if explicitly tracked in CalendarConfig
    const bookedVolume = Math.max(
      totalAreaOffers, 
      dateRule ? dateRule.current_booked_count || 0 : 0
    );
    
    const slotsRemaining = isLockedByAdmin ? 0 : Math.max(0, maxAllowedSlots - bookedVolume);

    return res.status(200).json({
      success: true,
      meta: {
        resolved_area: {
          _id: targetAreaId,
          name: closestArea.name
        },
        coordinates_evaluated: {
          latitude: resolvedLat,
          longitude: resolvedLng
        },
        date: (() => {
          const parts = getIstDateParts(targetDate);
          return parts ? `${parts.year}-${String(parts.month + 1).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}` : null;
        })(),
        is_locked: isLockedByAdmin,
        resolved_via: fallbackUsed ? "merchant_shop_fallback" : "explicit_params"
      },
      data: {
        max_slots: maxAllowedSlots,                    
        total_booked: bookedVolume,                  
        slots_remaining: slotsRemaining, 
        merchant_booked_count: merchantSpecificOffers 
      }
    });

  } catch (error) {
    console.error("Merchant Slot Query Coordinates Processing Error:", error);
    return res.status(500).json({
      success: false,
      message: "An error occurred while compiling regional calendar parameters using geospatial coordinates.",
      error: error.message
    });
  }
};
export const createOffer = async (req, res) => {
  try {
    const data = { ...req.body };
    const merchantId = req.merchant._id; // Extracted from auth middleware token validation

    // Helper: Safely normalize booleans from JSON or multipart form-data
    const parseBoolean = (value, fallback = true) => {
      if (value === undefined || value === null || value === "") return fallback;
      if (typeof value === "boolean") return value;
      if (typeof value === "string") {
        const lower = value.trim().toLowerCase();
        if (lower === "true" || lower === "1") return true;
        if (lower === "false" || lower === "0") return false;
      }
      return Boolean(value);
    };

    // 0. Duplicate Title Guard for Today
    const trimmedTitle = (data.title || "").trim();
    if (!trimmedTitle) {
      return res.status(400).json({
        success: false,
        message: "Offer title is required.",
      });
    }

    const todayBounds = getIstDayBounds(new Date());
    const startOfToday = todayBounds.start;
    const endOfToday = todayBounds.end;

    const escapedTitle = trimmedTitle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const duplicateOfferToday = await Offer.findOne({
      merchant_id: merchantId,
      title: { $regex: new RegExp(`^${escapedTitle}$`, "i") },
      is_deleted: false,
      createdAt: { $gte: startOfToday, $lte: endOfToday },
    }).select("title createdAt");

    if (duplicateOfferToday) {
      return res.status(409).json({
        success: false,
        message: `An offer titled "${trimmedTitle}" has already been created by your account today. Please choose a different title or wait until tomorrow to reuse it.`,
      });
    }

    // Extract explicit latitude/longitude from either the query params or the request body
    const lat = req.query.lat || req.body.lat;
    const lng = req.query.lng || req.body.lng;

    if (lat === undefined || lng === undefined || lat === "" || lng === "") {
      return res.status(400).json({
        success: false,
        message: "Explicit 'lat' and 'lng' positional coordinate parameters are required to deploy an offer.",
      });
    }

    const resolvedLat = Number(lat);
    const resolvedLng = Number(lng);

    if (isNaN(resolvedLat) || isNaN(resolvedLng)) {
      return res.status(400).json({
        success: false,
        message: "Provided geographic coordinates are invalid numbers.",
      });
    }

    // --- 1. PROCESS THUMBNAIL ASSET(S) ---
    let thumbnailsArray = [];

    // If multiple files were uploaded via fields (e.g. upload.fields([{ name: 'thumbnail', maxCount: 5 }]))
    if (req.files?.thumbnail) {
      thumbnailsArray = req.files.thumbnail.map((f) => `/uploads/${f.filename}`);
    } 
    // If a single file upload middleware was used (upload.single('thumbnail'))
    else if (req.file) {
      thumbnailsArray = [`/uploads/${req.file.filename}`];
    } 
    // If thumbnails were passed via req.body (array, comma-separated string, or single string)
    else if (data.thumbnail) {
      if (Array.isArray(data.thumbnail)) {
        thumbnailsArray = data.thumbnail;
      } else if (typeof data.thumbnail === "string") {
        try {
          const parsed = JSON.parse(data.thumbnail);
          thumbnailsArray = Array.isArray(parsed) ? parsed : [data.thumbnail];
        } catch {
          thumbnailsArray = data.thumbnail.split(",").map((t) => t.trim()).filter(Boolean);
        }
      }
    }
    data.thumbnail = thumbnailsArray;

    const { display_type, start_date, end_date } = data;

    // Standardize input fields into timezone-safe clean UTC Date instances
    const finalStartDate = parseIstStartDate(start_date);
    const finalEndDate = parseIstEndDate(end_date);
    if (start_date && !finalStartDate) {
      return res.status(400).json({ success: false, message: "Invalid start date." });
    }
    if (end_date && !finalEndDate) {
      return res.status(400).json({ success: false, message: "Invalid end date." });
    }

    let targetAreaId = null;

    // --- GEOLOCATION BOUNDARY RESOLUTION ---
    const geoResults = await Area.aggregate([
      {
        $geoNear: {
          near: {
            type: "Point",
            coordinates: [resolvedLng, resolvedLat], // [longitude, latitude]
          },
          distanceField: "distance_meters",
          spherical: true,
          query: { is_active: true },
        },
      },
      { $limit: 1 },
    ]);

    const closestArea = geoResults.length > 0 ? geoResults[0] : null;

    if (!closestArea) {
      return res.status(404).json({
        success: false,
        message: "The provided coordinates do not map into any active operational geofenced Area boundaries.",
      });
    }

    targetAreaId = closestArea._id;

    // Map coordinates into a standard GeoJSON Point object for the final Offer schema
    data.location = {
      type: "Point",
      coordinates: [resolvedLng, resolvedLat],
    };

    // --- START: CONDITIONAL CALENDAR CAPACITY VALIDATIONS ---
    if (display_type === "calendar") {
      if (!finalStartDate || !finalEndDate) {
        return res.status(400).json({
          success: false,
          message: "Both start and end dates must be selected to request a calendar visibility slot.",
        });
      }

      if (finalStartDate > finalEndDate) {
        return res.status(400).json({
          success: false,
          message: "The start date cannot occur after the campaign end date.",
        });
      }

      // --- CRITICAL RULE CHECK: Merchant Overlapping Window + 24-Hour Cooldown Guard ---
      const msIn24Hours = 24 * 60 * 60 * 1000;
      const startWithBuffer = new Date(finalStartDate.getTime() - msIn24Hours);
      const endWithBuffer = new Date(finalEndDate.getTime() + msIn24Hours);

      const existingOverlappingOffer = await Offer.findOne({
        merchant_id: merchantId,
        display_type: "calendar",
        is_active: true,
        is_deleted: false,
        $or: [
          {
            start_date: { $lte: endWithBuffer },
            end_date: { $gte: startWithBuffer },
          },
        ],
      });

      if (existingOverlappingOffer) {
        return res.status(400).json({
          success: false,
          message: "Validation Error: You already have a calendar campaign running in this time block, or you are violating the mandatory 24-hour cool-down period.",
        });
      }

      // --- REGIONAL CAPACITY SLOTS VERIFICATION ---
      const globalDefaultLimit = 5;
      const targetDateLookup = new Date(finalStartDate);

      const areaMerchantIds = await mongoose
        .model("MerchantShop")
        .find({ area_id: targetAreaId })
        .distinct("merchantId");

      const [dateRule, currentAreaBookingsCount] = await Promise.all([
        CalendarConfig.findOne({ area_id: targetAreaId, date: targetDateLookup }).lean(),
        Offer.countDocuments({
          display_type: "calendar",
          start_date: targetDateLookup,
          is_active: true,
          is_deleted: false,
          merchant_id: { $in: areaMerchantIds },
        }),
      ]);

      if (dateRule) {
        if (dateRule.is_locked) {
          return res.status(400).json({
            success: false,
            message: "Campaign creations for this specific date have been closed by the administrator in this area.",
          });
        }

        const effectiveBooked = Math.max(currentAreaBookingsCount, dateRule.current_booked_count || 0);
        if (effectiveBooked >= dateRule.max_allowed_offers) {
          return res.status(400).json({
            success: false,
            message: `The calendar limit for this date in your region has been reached (${dateRule.max_allowed_offers} offers max). Please select another day.`,
          });
        }
      } else {
        if (currentAreaBookingsCount >= globalDefaultLimit) {
          return res.status(400).json({
            success: false,
            message: `All standard default localized slots (${globalDefaultLimit}) for this start date are full in your sector.`,
          });
        }
      }
    }
    // --- END: CONDITIONAL CALENDAR LIMITATION VALIDATION ---

    // 2. Process Array Strings (Convert comma-separated tags from form-data arrays)
    if (typeof data.tags === "string") {
      data.tags = data.tags.split(",").map((tag) => tag.trim()).filter(Boolean);
    }

    // 3. Process product_id mapping array transformations
    if (data.product_id) {
      if (typeof data.product_id === "string") {
        data.product_id = data.product_id.split(",").map((id) => id.trim()).filter(Boolean);
      } else if (!Array.isArray(data.product_id)) {
        data.product_id = [data.product_id];
      }
    }

    // 4. Instantiate and Save the Document
    const newOffer = new Offer({
      ...data,
      title: trimmedTitle,
      merchant_id: merchantId,
      start_date: finalStartDate,
      end_date: finalEndDate,
      location: data.location,
      thumbnail: data.thumbnail || [],
      is_text_shown: parseBoolean(data.is_text_shown, true),
      isCustomImage: parseBoolean(data.isCustomImage, false),
      discount_percentage: data.discount_percentage ? Number(data.discount_percentage) : null,
      discount_value: data.discount_value ? Number(data.discount_value) : null,
      minimum_purchase_amount: data.minimum_purchase_amount ? Number(data.minimum_purchase_amount) : 0,
      number_of_winners: data.number_of_winners ? Number(data.number_of_winners) : null,
      free_quantity: data.free_quantity ? Number(data.free_quantity) : null,
      max_free_quantity: data.max_free_quantity ? Number(data.max_free_quantity) : null,
      tags: data.tags || [],
      product_id: data.product_id || [],
    });

    await newOffer.save();

    // 5. Post-Save Step: Increment regional slot counters
    if (display_type === "calendar") {
      const targetDateLookup = new Date(finalStartDate);
      await CalendarConfig.findOneAndUpdate(
        { area_id: targetAreaId, date: targetDateLookup },
        { $inc: { current_booked_count: 1 } },
        {
          upsert: true,
          new: true,
          setDefaultsOnInsert: true,
        }
      );
    }

    (async () => {
      try {
        await notifyNearbyUsersForNewOffer({
          offerId: newOffer._id,
          offerTitle: newOffer.title,
          discountPercentage: newOffer.discount_percentage,
          discountValue: newOffer.discount_value,
          merchantId,
          lat: resolvedLat,
          lng: resolvedLng,
          targetRadiusKm: 15,
        });
      } catch (notifyErr) {
        console.error("Async Nearby Offer Notification Error:", notifyErr.message);
      }
    })();

    await triggerAdminNotification(req, {
      title: "Merchant Offer Creation Submitted",
      message: `${req.merchant.name || "A merchant"} has created a new offer and is pending review.`,
      category: "offer_review",
      referenceId: merchantId,
    });

    return res.status(201).json({
      success: true,
      message: "Offer campaign submitted and listed successfully.",
      data: newOffer,
    });
  } catch (error) {
    console.error("Create Offer Coordinate Mapping Structural Failure Exception:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

const parseBoolean = (val, fallback = false) => {
  if (val === undefined || val === null) return fallback;
  if (typeof val === "boolean") return val;
  if (typeof val === "string") {
    const lower = val.trim().toLowerCase();
    if (lower === "true" || lower === "1") return true;
    if (lower === "false" || lower === "0") return false;
  }
  return Boolean(val);
};

/**
 * POST /api/offers/all
 * Creates an offer with display_type: "all".
 * Moderation rule:
 *  - isCustomImage: true  -> approval_status: "pending", is_active: false (needs admin verification)
 *  - isCustomImage: false -> approval_status: "approved", is_active: true (published immediately)
 */
export const createAllTypeOffer = async (req, res) => {
  try {
    const data = { ...req.body };
    const merchantId = req.merchant._id;

    // 0. Duplicate Title Guard for Today
    const trimmedTitle = (data.title || "").trim();
    if (!trimmedTitle) {
      return res.status(400).json({
        success: false,
        message: "Offer title is required.",
      });
    }

    //Time zeroed

    //lets fix it
    const todayBounds = getIstDayBounds(new Date());
    const startOfToday = todayBounds.start;
    const endOfToday = todayBounds.end;

    const escapedTitle = trimmedTitle.replace(/[.*+?^${}()|[]]/g, "$&");
    const duplicateOfferToday = await Offer.findOne({
      merchant_id: merchantId,
      title: { $regex: new RegExp(`^${escapedTitle}$`, "i") },
      is_deleted: false,
      createdAt: { $gte: startOfToday,$lte: endOfToday },
    }).select("title createdAt");

    if (duplicateOfferToday) {
      return res.status(409).json({
        success: false,
        message: `An offer titled "${trimmedTitle}" has already been created by your account today. Please choose a different title or wait until tomorrow to reuse it.`,
      });
    }

    // 1. Positional Coordinate Parameters Validation
    const lat = req.query.lat || req.body.lat;
    const lng = req.query.lng || req.body.lng;

    if (lat === undefined || lng === undefined || lat === "" || lng === "") {
      return res.status(400).json({
        success: false,
        message: "Explicit 'lat' and 'lng' positional coordinates are required to deploy this offer.",
      });
    }

    const resolvedLat = Number(lat);
    const resolvedLng = Number(lng);

    if (isNaN(resolvedLat) || isNaN(resolvedLng)) {
      return res.status(400).json({
        success: false,
        message: "Provided geographic coordinates are invalid numbers.",
      });
    }

    // 2. Validate Operational Geofenced Area
    const geoResults = await Area.aggregate([
      {
        $geoNear: {
          near: {
            type: "Point",
            coordinates: [resolvedLng, resolvedLat], // [longitude, latitude]
          },
          distanceField: "distance_meters",
          spherical: true,
          query: { is_active: true },
        },
      },
      { $limit: 1 },
    ]);

    if (!geoResults || geoResults.length === 0) {
      return res.status(404).json({
        success: false,
        message: "The provided coordinates do not fall within any active operational area boundary.",
      });
    }

    // 3. Process Uploaded Asset or Template Image
    if (req.file) {
      data.thumbnail = `/uploads/${req.file.filename}`;
    }

    if (!data.thumbnail) {
      return res.status(400).json({
        success: false,
        message: "A thumbnail image is required (upload an image file or provide a template image reference).",
      });
    }

    // 4. Custom Image Moderation Branching
    const isCustomImage = parseBoolean(data.isCustomImage, false);
    const requiresVerification = isCustomImage === true;

    // If verified by admin, starts as pending & offline; otherwise approved & live
    const approval_status = requiresVerification ? "pending" : "approved";
    const is_active = !requiresVerification;

    // 5. Date Standardizations
    const finalStartDate = parseIstStartDate(data.start_date, true);
    const finalEndDate = parseIstEndDate(data.end_date);

    if (finalEndDate && finalStartDate > finalEndDate) {
      return res.status(400).json({
        success: false,
        message: "The start date cannot be scheduled after the end date.",
      });
    }

    // 6. Normalize Tags and Product Arrays
    let resolvedTags = [];
    if (typeof data.tags === "string") {
      resolvedTags = data.tags.split(",").map((t) => t.trim()).filter(Boolean);
    } else if (Array.isArray(data.tags)) {
      resolvedTags = data.tags;
    }

    let resolvedProductIds = [];
    if (data.product_id) {
      if (typeof data.product_id === "string") {
        resolvedProductIds = data.product_id
          .split(",")
          .map((id) => id.trim())
          .filter(Boolean);
      } else if (Array.isArray(data.product_id)) {
        resolvedProductIds = data.product_id;
      }
    }

    // 7. Instantiate and Save Offer
    const newOffer = new Offer({
      ...data,
      merchant_id: merchantId,
      display_type: "all", // Strictly locked to "all"
      isCustomImage,
      approval_status,
      is_active,
      title: trimmedTitle,
      thumbnail: data.thumbnail,
      start_date: finalStartDate,
      end_date: finalEndDate,
      tags: resolvedTags,
      product_id: resolvedProductIds,
      location: {
        type: "Point",
        coordinates: [resolvedLng, resolvedLat],
      },
      discount_percentage: data.discount_percentage ? Number(data.discount_percentage) : null,
      discount_value: data.discount_value ? Number(data.discount_value) : null,
      minimum_purchase_amount: data.minimum_purchase_amount ? Number(data.minimum_purchase_amount) : 0,
      number_of_winners: data.number_of_winners ? Number(data.number_of_winners) : null,
      free_quantity: data.free_quantity ? Number(data.free_quantity) : 1,
      max_free_quantity: data.max_free_quantity ? Number(data.max_free_quantity) : 1,
    });

    await newOffer.save();

    // 8. Push Notifications (Only if published immediately)
    if (!requiresVerification) {
      (async () => {
        try {
          if (typeof notifyNearbyUsersForNewOffer === "function") {
            await notifyNearbyUsersForNewOffer({
              offerId: newOffer._id,
              offerTitle: newOffer.title,
              discountPercentage: newOffer.discount_percentage,
              discountValue: newOffer.discount_value,
              merchantId,
              lat: resolvedLat,
              lng: resolvedLng,
              targetRadiusKm: 15,
            });
          }
        } catch (notifyErr) {
          console.error("Async Nearby Offer Notification Error:", notifyErr.message);
        }
      })();
    }

    await triggerAdminNotification(req, {
          title: "Merchant Offer Creation Submitted",
          message: `${"A merchant"} has created an offer.`,
          category: "offer_review",
          referenceId: merchantId
        });

    return res.status(201).json({
      success: true,
      message: requiresVerification
        ? "Offer created with custom artwork. It has been routed to the admin verification queue before going live."
        : "Offer created and published live immediately.",
      approval_status: newOffer.approval_status,
      is_active: newOffer.is_active,
      data: newOffer,
    });
  } catch (error) {
    console.error("Create Offer Type 'All' Error:", error);
    return res.status(500).json({
      success: false,
      message: "An error occurred while creating the offer.",
      error: error.message,
    });
  }
};


// Helper to normalize dates to strict UTC midnight
const normalizeDate = (dateString) => {
  if (!dateString) return null;
  return parseIstStartDate(dateString);
};

// --- 1. READ: Get All Active Offers (Merchant Dashboard View) ---
export const getMerchantOffers = async (req, res) => {
  try {
    const { display_type, search } = req.query;
    
    // Base filter: Only fetch non-deleted offers belonging to this logged-in merchant
    let query = { merchant_id: req.merchant._id, is_deleted: false };

    if (display_type && display_type !== "all") {
      query.display_type = display_type;
    }

    if (search) {
      query.$or = [
        { title: { $regex: search, $options: "i" } },
        { tags: { $in: [search.toLowerCase()] } }
      ];
    }

    const offers = await Offer.find(query)
      .populate("offer_type_id", "label value")
      .populate({
        path: "product_id",
        select: "name thumbnail images price discounted_price unit_size stock specifications"
      })
      .sort({ createdAt: -1 })
      .lean();

    res.status(200).json({ 
      success: true, 
      count: offers.length, 
      data: offers 
    });
  } catch (error) {
    console.error("Get Merchant Offers Error:", error);
    res.status(500).json({ 
      success: false, 
      message: "Failed to retrieve merchant offers.", 
      error: error.message 
    });
  }
};

// --- 2. READ: Get Single Offer Details ---
export const getOfferDetails = async (req, res) => {
  try {
    const { id } = req.params;

    const offer = await Offer.findOne({ _id: id, is_deleted: false })
      .populate("offer_type_id", "label value");

    if (!offer) {
      return res.status(404).json({ success: false, message: "Offer campaign not found." });
    }

    
    res.status(200).json({ success: true, data: offer });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// --- 3. UPDATE: Modify Offer Campaign ---
export const updateOffer = async (req, res) => {
  try {
    const { id } = req.params;
    let updates = { ...req.body };

    // Find the original offer to evaluate slot adjustments if data shifts
    const existingOffer = await Offer.findOne({ _id: id, merchant_id: req.merchant._id, is_deleted: false });
    if (!existingOffer) {
      return res.status(404).json({ success: false, message: "Offer asset not found or unauthorized access." });
    }

    // Handle Multipart Image Replacement 
    if (req.file) {
      updates.thumbnail = `/uploads/${req.file.filename}`;
    }

    // Handle stringified tags array from frontend FormData 
    if (typeof updates.tags === "string") {
      updates.tags = updates.tags.split(",").map(t => t.trim()).filter(Boolean);
    }

    // Parse primitive numeric strings explicitly for validation
    if (updates.discount_percentage) updates.discount_percentage = Number(updates.discount_percentage);
    if (updates.discount_value) updates.discount_value = Number(updates.discount_value);
    if (updates.minimum_purchase_amount) updates.minimum_purchase_amount = Number(updates.minimum_purchase_amount);
    if (updates.number_of_winners) updates.number_of_winners = Number(updates.number_of_winners);

    // --- STRAT: CALENDAR SLOT TIMELINE RE-CALCULATION LOGIC ---
    const oldDisplayType = existingOffer.display_type;
    const newDisplayType = updates.display_type || oldDisplayType;
    
    const oldParts = existingOffer.start_date ? getIstDateParts(existingOffer.start_date) : null;
    const oldDateKey = oldParts ? `${oldParts.year}-${String(oldParts.month + 1).padStart(2, "0")}-${String(oldParts.day).padStart(2, "0")}` : null;
    const newStart = updates.start_date ? parseIstStartDate(updates.start_date) : existingOffer.start_date;
    const newParts = newStart ? getIstDateParts(newStart) : null;
    const newDateKey = newParts ? `${newParts.year}-${String(newParts.month + 1).padStart(2, "0")}-${String(newParts.day).padStart(2, "0")}` : oldDateKey;

    // Check availability parameters IF the offer is shifting TO calendar, or CHANGING calendar dates
    if (newDisplayType === "calendar" && (oldDisplayType !== "calendar" || oldDateKey !== newDateKey)) {
      if (!updates.start_date && !existingOffer.start_date) {
        return res.status(400).json({ success: false, message: "A start date is mandatory for calendar positions." });
      }

      const targetDate = normalizeDate(updates.start_date || existingOffer.start_date);
      const dateRule = await CalendarConfig.findOne({ date: targetDate });
      const globalDefaultLimit = 5;

      if (dateRule) {
        if (dateRule.is_locked) {
          return res.status(400).json({ success: false, message: "The selected date is closed by administration." });
        }
        if (dateRule.current_booked_count >= dateRule.max_allowed_offers) {
          return res.status(400).json({ success: false, message: "Target date allocation limit is fully complete." });
        }
      } else {
        const liveCount = await Offer.countDocuments({ display_type: "calendar", start_date: targetDate, is_deleted: false, is_active: true });
        if (liveCount >= globalDefaultLimit) {
          return res.status(400).json({ success: false, message: "All default open positions for this date are full." });
        }
      }
    }
    // --- END: CALENDAR SLOT TIMELINE RE-CALCULATION LOGIC ---

    // Finalize date updates structures securely
    if (updates.start_date) {
      updates.start_date = normalizeDate(updates.start_date);
    }
    if (updates.end_date) {
      updates.end_date = parseIstEndDate(updates.end_date);
      if (!updates.end_date) {
        return res.status(400).json({ success: false, message: "Invalid end date." });
      }
    }

    // Execute database changes
    const updatedOffer = await Offer.findByIdAndUpdate(
      id,
      { $set: updates },
      { new: true, runValidators: true }
    );

    // --- START: ADJUST BOOKING TRACKER COUNTERS POST-UPDATE ---
    // Scenario A: Swapped execution dates within calendar channels
    if (oldDisplayType === "calendar" && newDisplayType === "calendar" && oldDateKey !== newDateKey) {
      await CalendarConfig.findOneAndUpdate({ date: normalizeDate(oldDateKey) }, { $inc: { current_booked_count: -1 } });
      await CalendarConfig.findOneAndUpdate({ date: normalizeDate(newDateKey) }, { $inc: { current_booked_count: 1 } }, { upsert: true });
    }
    // Scenario B: Transformed from general asset to calendar layout position
    else if (oldDisplayType !== "calendar" && newDisplayType === "calendar") {
      await CalendarConfig.findOneAndUpdate({ date: normalizeDate(newDateKey) }, { $inc: { current_booked_count: 1 } }, { upsert: true });
    }
    // Scenario C: Removed from calendar layout structure, converting back to default
    else if (oldDisplayType === "calendar" && newDisplayType !== "calendar") {
      await CalendarConfig.findOneAndUpdate({ date: normalizeDate(oldDateKey) }, { $inc: { current_booked_count: -1 } });
    }
    // --- END: ADJUST BOOKING TRACKER COUNTERS POST-UPDATE ---

    res.status(200).json({ success: true, message: "Offer data updated correctly", data: updatedOffer });
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
};

// --- 4. DELETE: Soft Delete Offer Campaign ---
export const deleteOffer = async (req, res) => {
  try {
    const { id } = req.params;

    const offer = await Offer.findOne({ _id: id, merchant_id: req.merchant._id, is_deleted: false });
    if (!offer) {
      return res.status(404).json({ success: false, message: "Offer not found or unauthorized." });
    }

    // Flag soft delete state parameters
    offer.is_deleted = true;
    offer.is_active = false;
    await offer.save();

    // If a calendar campaign is deleted, free up a slot on the admin grid
    if (offer.display_type === "calendar" && offer.start_date) {
      const targetDate = normalizeDate(offer.start_date);
      await CalendarConfig.findOneAndUpdate(
        { date: targetDate },
        { $inc: { current_booked_count: -1 } }
      );
    }

    res.status(200).json({ success: true, message: "Campaign dropped and removed from visibility pools." });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

export const searchOffersByDisplayType = async (req, res) => {
  try {
    const { display_type } = req.params; // e.g., /api/offers/search/calendar
    const { q, page = 1, limit = 10 } = req.query; // e.g., ?q=sale&page=1&limit=10

    // 1. Validate display_type against your Mongoose Schema enum bounds
    const validDisplayTypes = ["banner", "calendar", "all"];
    if (!validDisplayTypes.includes(display_type)) {
      return res.status(400).json({
        success: false,
        message: `Invalid display type. Must be one of: ${validDisplayTypes.join(", ")}`
      });
    }

    // 2. Build the query object leveraging indexes
    // Only fetch non-deleted, active offers belonging to the logged-in merchant
    let query = {
      merchant_id: req.merchant._id,
      display_type: display_type,
      is_deleted: false,
      is_active: true
    };

    // 3. Add optional text/tag search if string 'q' is present
    if (q && q.trim() !== "") {
      const searchRegex = new RegExp(q.trim(), "i");
      query.$or = [
        { title: { $regex: searchRegex } },
        { description: { $regex: searchRegex } },
        { tags: { $in: [q.trim().toLowerCase()] } }
      ];
    }

    // 4. Implement Pagination for scalable frontend performance
    const skip = (Number(page) - 1) * Number(limit);

    const [offers, totalCount] = await Promise.all([
      Offer.find(query)
        .populate("offer_type_id", "label value")
        .sort({ start_date: 1, createdAt: -1 }) // Ordered chronologically
        .skip(skip)
        .limit(Number(limit)),
      Offer.countDocuments(query)
    ]);

    res.status(200).json({
      success: true,
      count: offers.length,
      pagination: {
        totalItems: totalCount,
        totalPages: Math.ceil(totalCount / limit),
        currentPage: Number(page),
        limit: Number(limit)
      },
      data: offers
    });

  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// --- Get Active Present-Day Campaigns (Customer View) ---
// --- Get Active Present-Day Campaigns (Customer View optimized for IST) ---
// --- Get Active Present-Day Campaigns (Customer View optimized for IST) ---
export const getActiveOffersForToday = async (req, res) => {
  try {
    const { display_type } = req.query; // Optional filter: 'banner', 'calendar', or 'all'
    
    const now = new Date();
    const todayBounds = getIstDayBounds(now);
    const searchThresholdUTC = todayBounds.start;
    const todayEndUTC = todayBounds.end;

    // 2. Build the query object
    // Rules: 
    // - Must be active and not deleted
    // - start_date must be less than or equal to current time (it has already started)
    // - end_date must be greater than or equal to the START of today in IST (it hasn't expired before today)
    let query = {
      is_deleted: false,
      is_active: true,
      start_date: { $lte: now },                  // Campaign has officially kicked off
      end_date: { $gte: searchThresholdUTC }      // Campaign ends today or in the future
    };

    // 3. Handle optional display layout structures
    if (display_type && display_type !== "all") {
      query.display_type = display_type;
    }

    // 4. Execute lookups
    const liveOffers = await Offer.find(query)
      .populate("merchant_id", "store_name logo address contact_phone")
      .populate("offer_type_id", "label value")
      .sort({ is_featured: -1, createdAt: -1 });

    res.status(200).json({
      success: true,
      count: liveOffers.length,
      timezone: "IST (Asia/Kolkata)",
      evaluated_date_start: searchThresholdUTC.toISOString(),
      data: liveOffers
    });

  } catch (error) {
    console.error("IST Daily Offers Extraction Failure:", error);
    res.status(500).json({ 
      success: false, 
      message: "Unable to retrieve today's campaign catalog streams." 
    });
  }
};

// ==========================================
// ADMINISTRATIVE PLATFORM OVERVIEWS
// ==========================================

// --- 1. Read Master Offers Queue (Admin Dashboard view) ---


export const getAllOffersAdmin = async (req, res) => {
  try {
    const { 
      page = 1, 
      limit = 10, 
      search = "", 
      display_type, 
      status, // 'active' | 'scheduled' | 'expired' | 'paused' | 'draft'
      category_id,
      merchant_id,
      startDate,
      endDate
    } = req.query;

    const andConditions = [{ is_deleted: false }];

    // 1. Text Search across Title, Description, and Tags
    if (search && search.trim() !== "") {
      const cleanSearch = search.trim();
      const searchRegex = new RegExp(cleanSearch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      andConditions.push({
        $or: [
          { title: { $regex: searchRegex } },
          { description: { $regex: searchRegex } },
          { tags: { $in: [new RegExp(cleanSearch, "i")] } }
        ]
      });
    }

    // 2. Placement Layout Filtering
    if (display_type && display_type !== "all") {
      andConditions.push({ display_type });
    }

    // 3. Category & Merchant Relational Filters
    if (category_id && mongoose.Types.ObjectId.isValid(category_id)) {
      andConditions.push({
        $or: [
          { category_id: category_id },
          { offer_type_id: category_id }
        ]
      });
    }

    if (merchant_id && mongoose.Types.ObjectId.isValid(merchant_id)) {
      andConditions.push({ merchant_id });
    }

    // 4. Temporal & Lifecycle Status Filtering
    const now = new Date();

    if (status === "active") {
      andConditions.push({
        is_active: true,
        is_paused: false,
        is_draft: false,
        start_date: { $lte: now },
        end_date: { $gte: now }
      });
    } else if (status === "scheduled") {
      andConditions.push({
        is_active: true,
        is_paused: false,
        is_draft: false,
        start_date: { $gt: now }
      });
    } else if (status === "expired") {
      andConditions.push({
        $or: [
          { is_active: false },
          { end_date: { $lt: now } }
        ]
      });
    } else if (status === "paused") {
      andConditions.push({ is_paused: true });
    } else if (status === "draft") {
      andConditions.push({ is_draft: true });
    }

    // 5. Date Range Filtering (Inclusive)
    if (startDate && endDate) {
      const start = parseIstStartDate(startDate);
      const end = parseIstEndDate(endDate);

      andConditions.push({
        createdAt: { $gte: start, $lte: end }
      });
    }

    const query = { $and: andConditions };

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 10));
    const skip = (pageNum - 1) * limitNum;

    // Concurrently fetch records and count
    const [offers, totalCount] = await Promise.all([
      Offer.find(query)
        .populate({
          path: "merchant_id",
          select: "name email phone city isVerified isBlueTickEnabled status deliveryPricing"
        })
        .populate({
          path: "offer_type_id",
          select: "label value icon"
        })
        .populate({
          path: "category_id",
          select: "label name value image"
        })
        .populate({
          path: "sub_offer_type_id",
          select: "label value icon"
        })
        .populate({
          path: "product_id",
          select: "name price discounted_price thumbnail sku"
        })
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limitNum)
        .lean(),
      Offer.countDocuments(query)
    ]);

    const totalPages = Math.ceil(totalCount / limitNum) || 1;

    return res.status(200).json({
      success: true,
      count: offers.length,
      total: totalCount,
      pages: totalPages,
      pagination: {
        total: totalCount,
        totalItems: totalCount,
        totalPages,
        pages: totalPages,
        currentPage: pageNum,
        page: pageNum,
        limit: limitNum
      },
      data: offers
    });

  } catch (error) {
    console.error("Admin Catalog Retrieval Error:", error);
    return res.status(500).json({ 
      success: false, 
      message: "An internal server error occurred while retrieving offers.", 
      error: error.message 
    });
  }
};

export const disableOfferAdmin = async (req, res) => {
  try {
    const { id } = req.params;
    const { pause_reason } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid Offer ID format." });
    }

    const offer = await Offer.findOne({ _id: id, is_deleted: false });
    if (!offer) {
      return res.status(404).json({
        success: false,
        message: "Target offer not found in directory.",
      });
    }

    // --- IDENTIFY VERIFIER (Admin vs Staff) ---
    const verifierId = req.superAdmin?._id || req.admin?._id || req.staff?._id || req.user?._id || null;
    let verifierModel = null;

    if (req.superAdmin || req.admin) {
      verifierModel = "SuperAdmin";
    } else if (req.staff) {
      verifierModel = "Staff";
    } else if (req.user) {
      verifierModel = req.user.role === "staff" ? "Staff" : "SuperAdmin";
    }

    // Apply disable & pause state
    offer.is_active = false;
    offer.is_paused = true;
    offer.paused_at = new Date();
    if (pause_reason && pause_reason.trim()) {
      offer.pause_reason = pause_reason.trim();
    }

    // --- RECORD AUDIT TRAIL ---
    if (verifierId) {
      offer.approved_by = verifierId;
      offer.approved_by_model = verifierModel;
    }

    await offer.save();

    return res.status(200).json({
      success: true,
      message: "Offer has been successfully disabled and paused.",
      data: offer,
    });
  } catch (error) {
    console.error("Disable Offer Admin Error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to disable offer campaign.",
      error: error.message,
    });
  }
};

// --- 2. Read Deep Offer & Merchant Correlation (Admin Detail View) ---
export const getOfferDetailWithMerchantAdmin = async (req, res) => {
  try {
    const { id } = req.params;

    // Finds target campaign and resolves full parent entity parameters
    const offerDetails = await Offer.findOne({ _id: id, is_deleted: false })
      .populate({
        path: "merchant_id",
        select: "store_name owner_name email contact_phone alternative_phone address business_type is_verified createdAt"
      })
      .populate("offer_type_id", "label value");

    if (!offerDetails) {
      return res.status(404).json({ 
        success: false, 
        message: "The requested campaign data footprint does not exist or has been deleted." 
      });
    }

    res.status(200).json({
      success: true,
      data: offerDetails
    });

  } catch (error) {
    console.error("Admin Complete Identity Resolve Failure:", error);
    res.status(500).json({ success: false, message: "Internal metadata populating routine error." });
  }
};

// --- Revive Past/Archived Offer Campaign (Merchant Action) ---
export const revivePastOffer = async (req, res) => {
  try {
    const { id } = req.params;
    const { start_date, end_date } = req.body;

    if (!start_date || !end_date) {
      return res.status(400).json({ 
        success: false, 
        message: "Both new start and end dates are required to revive a campaign." 
      });
    }

    // 1. Isolate target offer and ensure it belongs to the logged-in merchant
    const existingOffer = await Offer.findOne({ _id: id, merchant_id: req.merchant._id });
    if (!existingOffer) {
      return res.status(404).json({ success: false, message: "Target campaign asset not found." });
    }

    // 2. Strict Timezone Normalization matching BachatBazarr engine rules
    const finalStartDate = parseIstStartDate(start_date);
    const finalEndDate = parseIstEndDate(end_date);
    if (!finalStartDate || !finalEndDate) {
      return res.status(400).json({ success: false, message: "Invalid start_date or end_date." });
    }

    if (finalEndDate < finalStartDate) {
      return res.status(400).json({ success: false, message: "End date cannot occur before the start date." });
    }

    // 3. Conditional Calendar Allocation Check (Only if layout configuration is 'calendar')
    if (existingOffer.display_type === "calendar") {
      const dateRule = await CalendarConfig.findOne({ date: finalStartDate });
      const globalDefaultLimit = 5;

      if (dateRule) {
        if (dateRule.is_locked) {
          return res.status(400).json({ 
            success: false, 
            message: "Campaign creations for this target date have been locked by administration." 
          });
        }
        if (dateRule.current_booked_count >= dateRule.max_allowed_offers) {
          return res.status(400).json({ 
            success: false, 
            message: `The calendar limit for this date has been reached (${dateRule.max_allowed_offers} max). Please pick a different day.` 
          });
        }
      } else {
        const activeLiveBookings = await Offer.countDocuments({
          display_type: "calendar",
          start_date: finalStartDate,
          is_active: true,
          is_deleted: false
        });

        if (activeLiveBookings >= globalDefaultLimit) {
          return res.status(400).json({ 
            success: false, 
            message: `All standard baseline slots (${globalDefaultLimit}) for this date are full.` 
          });
        }
      }
    }

    // 4. Perform atomic update: Reset flags, clear deletion status, and load new timestamps
    existingOffer.start_date = finalStartDate;
    existingOffer.end_date = finalEndDate;
    existingOffer.is_active = true;
    existingOffer.is_deleted = false; // Restores item cleanly if it was previously trashed

    await existingOffer.save();

    // 5. Increment tracker ticker if slot is a calendar position
    if (existingOffer.display_type === "calendar") {
      await CalendarConfig.findOneAndUpdate(
        { date: finalStartDate },
        { $inc: { current_booked_count: 1 } },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );
    }

    res.status(200).json({
      success: true,
      message: "Campaign revived and re-listed successfully.",
      data: existingOffer
    });

  } catch (error) {
    console.error("Offer Revival Processing Failure:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};


export const revivePastOffersBatch = async (req, res) => {
  try {
    const merchantId = req.merchant._id;
    const { offerIds, offers, start_date, end_date } = req.body;

    // 1. Normalize input payload into uniform items
    let targets = [];

    if (Array.isArray(offers) && offers.length > 0) {
      targets = offers.map((item) => ({
        id: item.id || item._id || item.offerId,
        startDate: item.start_date || start_date,
        endDate: item.end_date || end_date,
      }));
    } else if (Array.isArray(offerIds) && offerIds.length > 0) {
      targets = offerIds.map((id) => ({
        id,
        startDate: start_date,
        endDate: end_date,
      }));
    } else if (req.params.id) {
      targets = [{ id: req.params.id, startDate: start_date, endDate: end_date }];
    }

    if (targets.length === 0) {
      return res.status(400).json({
        success: false,
        message: "No offer IDs provided for revival.",
      });
    }

    const uniqueIds = [...new Set(targets.map((t) => t.id).filter(Boolean))];

    // 2. Fetch existing records owned by this merchant
    const existingOffers = await Offer.find({
      _id: { $in: uniqueIds },
      merchant_id: merchantId,
    });

    const offerMap = new Map(existingOffers.map((o) => [o._id.toString(), o]));

    const revivedOffers = [];
    const failedOffers = [];
    const calendarSlotReservations = new Map(); // key: UTC timestamp -> count to increment

    const globalDefaultLimit = 5;

    // 3. Validate each target item
    for (const target of targets) {
      const { id, startDate, endDate } = target;
      const offer = offerMap.get(id?.toString());

      if (!offer) {
        failedOffers.push({ id, reason: "Offer not found or unauthorized." });
        continue;
      }

      if (!startDate || !endDate) {
        failedOffers.push({ id, reason: "Both start_date and end_date are required." });
        continue;
      }

      const finalStartDate = parseIstStartDate(startDate);
      const finalEndDate = parseIstEndDate(endDate);
      if (!finalStartDate || !finalEndDate) {
        failedOffers.push({ id, reason: "Invalid start_date or end_date." });
        continue;
      }

      if (finalEndDate < finalStartDate) {
        failedOffers.push({ id, reason: "End date cannot be prior to start date." });
        continue;
      }

      // 4. Calendar slot validation (if display_type === "calendar")
      if (offer.display_type === "calendar") {
        const dateKey = finalStartDate.getTime();
        const pendingCount = calendarSlotReservations.get(dateKey) || 0;

        const dateRule = await CalendarConfig.findOne({ date: finalStartDate });

        if (dateRule) {
          if (dateRule.is_locked) {
            failedOffers.push({ id, reason: `Target date ${finalStartDate.toISOString().split("T")[0]} is locked.` });
            continue;
          }
          if (dateRule.current_booked_count + pendingCount >= dateRule.max_allowed_offers) {
            failedOffers.push({
              id,
              reason: `Calendar limit reached for ${finalStartDate.toISOString().split("T")[0]} (Max: ${dateRule.max_allowed_offers}).`,
            });
            continue;
          }
        } else {
          const activeLiveBookings = await Offer.countDocuments({
            display_type: "calendar",
            start_date: finalStartDate,
            is_active: true,
            is_deleted: false,
          });

          if (activeLiveBookings + pendingCount >= globalDefaultLimit) {
            failedOffers.push({
              id,
              reason: `Standard slots full for ${finalStartDate.toISOString().split("T")[0]} (Max: ${globalDefaultLimit}).`,
            });
            continue;
          }
        }

        // Track in-flight reservation
        calendarSlotReservations.set(dateKey, pendingCount + 1);
      }

      // 5. Apply state changes
      offer.start_date = finalStartDate;
      offer.end_date = finalEndDate;
      offer.is_active = true;
      offer.is_deleted = false;

      await offer.save();
      revivedOffers.push(offer);
    }

    // 6. Bulk increment booked calendar slots for successfully revived offers
    for (const [dateTimestamp, count] of calendarSlotReservations.entries()) {
      await CalendarConfig.findOneAndUpdate(
        { date: new Date(dateTimestamp) },
        { $inc: { current_booked_count: count } },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );
    }

    return res.status(200).json({
      success: true,
      message: `Processed ${targets.length} item(s). Revived: ${revivedOffers.length}, Failed: ${failedOffers.length}.`,
      revivedCount: revivedOffers.length,
      failedCount: failedOffers.length,
      data: revivedOffers,
      failed: failedOffers,
    });
  } catch (error) {
    console.error("Batch Offer Revival Error:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};


export const getOffersStatsSummary = async (req, res) => {
  try {
    const { startDate, endDate } = req.query;

    if (!startDate || !endDate) {
      return res.status(400).json({
        success: false,
        message: "Both startDate and endDate parameters are required to calculate range metrics.",
      });
    }

    const currentStart = parseIstStartDate(startDate);
    const currentEnd = parseIstEndDate(endDate);
    if (!currentStart || !currentEnd) {
      return res.status(400).json({ success: false, message: "Invalid startDate or endDate." });
    }

    // --- AUTOMATIC TREND RANGE COMPUTATION ---
    // Calculate the length of the selected window in milliseconds to dynamically compute the historical comparison baseline
    const timeFrameDelta = currentEnd.getTime() - currentStart.getTime();
    const previousStart = new Date(currentStart.getTime() - timeFrameDelta);
    const previousEnd = new Date(currentStart.getTime() - 1); // Up to the millisecond before the current range

    // --- AGGREGATION PIPELINE FOR THE CURRENT WINDOW ---
    const currentStatsArray = await Offer.aggregate([
      {
        $match: {
          is_deleted: false,
          createdAt: { $gte: currentStart, $lte: currentEnd }
        }
      },
      {
        $group: {
          _id: null,
          totalOffers: { $sum: 1 },
          activeOffers: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ["$is_active", true] },
                    { $lte: ["$start_date", currentEnd] },
                    { $gte: ["$end_date", currentStart] }
                  ]
                },
                1,
                0
              ]
            }
          },
          hotOffers: {
            // Hot Offers metrics computed by identifying campaigns containing specific priority layout configurations or winners limits
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ["$is_active", true] },
                    { $gt: ["$number_of_winners", 0] }
                  ]
                },
                1,
                0
              ]
            }
          },
          // Aggregate potential or documented winner metrics as high fidelity redemption counters
          offersRedeemed: { $sum: { $ifNull: ["$number_of_winners", 0] } }
        }
      }
    ]);

    // --- AGGREGATION PIPELINE FOR THE HISTORICAL WORKSPACE WINDOW ---
    const previousStatsArray = await Offer.aggregate([
      {
        $match: {
          is_deleted: false,
          createdAt: { $gte: previousStart, $lte: previousEnd }
        }
      },
      {
        $group: {
          _id: null,
          totalOffers: { $sum: 1 },
          activeOffers: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ["$is_active", true] },
                    { $lte: ["$start_date", previousEnd] },
                    { $gte: ["$end_date", previousStart] }
                  ]
                },
                1,
                0
              ]
            }
          },
          hotOffers: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ["$is_active", true] },
                    { $gt: ["$number_of_winners", 0] }
                  ]
                },
                1,
                0
              ]
            }
          },
          offersRedeemed: { $sum: { $ifNull: ["$number_of_winners", 0] } }
        }
      }
    ]);

    // Extract computed buckets or default to zero structure arrays
    const current = currentStatsArray[0] || { totalOffers: 0, activeOffers: 0, hotOffers: 0, offersRedeemed: 0 };
    const previous = previousStatsArray[0] || { totalOffers: 0, activeOffers: 0, hotOffers: 0, offersRedeemed: 0 };

    // --- MATRICES TREND CALCULATOR FUNCTION ---
    const calculateTrend = (currentVal, previousVal) => {
      if (!previousVal || previousVal === 0) {
        return { value: currentVal > 0 ? "+100%" : "0%", isPositive: currentVal > 0 };
      }
      const percentageChange = (((currentVal - previousVal) / previousVal) * 100).toFixed(1);
      const isPositive = currentVal >= previousVal;
      return {
        value: `${isPositive ? "+" : ""}${percentageChange}%`,
        isPositive
      };
    };

    // Compile dynamic trends map
    const responsePayload = {
      totalOffers: current.totalOffers,
      activeOffers: current.activeOffers,
      hotOffers: current.hotOffers,
      offersRedeemed: current.offersRedeemed,
      trends: {
        total: calculateTrend(current.totalOffers, previous.totalOffers),
        active: calculateTrend(current.activeOffers, previous.activeOffers),
        hot: calculateTrend(current.hotOffers, previous.hotOffers),
        redeemed: calculateTrend(current.offersRedeemed, previous.offersRedeemed)
      }
    };

    res.status(200).json({
      success: true,
      data: responsePayload
    });

  } catch (error) {
    console.error("Analytics Aggregation Failure:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};



/**
 * PATCH /api/offers/:id/toggle-pause
 * Toggles an offer between active and paused states.
 * Body: { "reason": "Stock exhausted for today" } (optional)
 */
export const togglePauseOffer = async (req, res) => {
  try {
    const { id } = req.params;
    const merchantId = req.merchant?._id;
    const { reason } = req.body;

    const offer = await Offer.findOne({ _id: id, merchant_id: merchantId, is_deleted: false });
    if (!offer) {
      return res.status(404).json({
        success: false,
        message: "Offer not found or unauthorized.",
      });
    }

    if (offer.is_draft) {
      return res.status(400).json({
        success: false,
        message: "Draft campaigns cannot be paused or resumed.",
      });
    }

    const nextState = !offer.is_paused;
    offer.is_paused = nextState;
    offer.paused_at = nextState ? new Date() : null;
    offer.pause_reason = nextState ? (reason?.trim() || "Paused by merchant") : null;

    await offer.save();

    return res.status(200).json({
      success: true,
      message: nextState ? "Offer has been paused." : "Offer has been resumed successfully.",
      data: {
        offerId: offer._id,
        is_paused: offer.is_paused,
        paused_at: offer.paused_at,
        pause_reason: offer.pause_reason || 'yuhi',
      },
    });
  } catch (error) {
    console.error("Toggle Pause Offer Error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to update offer pause status.",
      error: error.message,
    });
  }
};