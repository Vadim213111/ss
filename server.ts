console.log('Server starting...');
import express from 'express';
import { createServer as createViteServer } from 'vite';
import path from 'path';
import cors from 'cors';
import multer from 'multer';
import cron from 'node-cron';
import fs from 'fs';
import xlsx from 'xlsx';
import admin from 'firebase-admin';

import { 
  dbGet, 
  dbAll, 
  dbRun, 
  getSimalandStocksBatch, 
  getSimalandPrices, 
  getSimalandDimensions, 
  getSimalandDataCombined,
  updateWBStocks, 
  updateWBPrices, 
  updateOzonStocks,
  updateOzonPrices,
  calcFinalPrice 
} from './src/services/syncService';

// Initialize Firebase Admin
let firestore: admin.firestore.Firestore;
try {
  console.log('Initializing Firebase Admin...');
  if (admin.apps.length === 0) {
    let projectId = undefined;
    let databaseId = undefined;
    try {
      const configPath = path.join(process.cwd(), 'firebase-applet-config.json');
      if (fs.existsSync(configPath)) {
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        projectId = config.projectId;
        databaseId = config.firestoreDatabaseId;
        console.log(`Found firebase-applet-config.json, using projectId: ${projectId}, databaseId: ${databaseId}`);
      }
    } catch (e) {
      console.warn('Could not read firebase-applet-config.json', e);
    }

    if (process.env.FIREBASE_SERVICE_ACCOUNT) {
      admin.initializeApp({
        credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)),
        projectId: projectId
      });
      console.log('Firebase Admin initialized with service account');
    } else {
      console.log('No FIREBASE_SERVICE_ACCOUNT found, attempting default initialization...');
      admin.initializeApp({ projectId: projectId });
      console.log('Firebase Admin initialized with default credentials');
    }
    firestore = new admin.firestore.Firestore({ projectId, databaseId });
  } else {
    console.log('Firebase Admin already initialized');
    firestore = admin.firestore();
  }
} catch (error) {
  console.error('Firebase Admin initialization error:', error);
  console.log('Continuing without Firebase Admin. Auth middleware will fail.');
}

const app = express();
const PORT = 3000;

app.use(cors());
app.use(express.json());

// Auth Middleware
const authMiddleware = async (req: any, res: any, next: any) => {
  if (admin.apps.length === 0) {
    console.error('Firebase Admin not initialized');
    return res.status(500).json({ error: 'Firebase Admin not initialized' });
  }

  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    console.warn(`Unauthorized access attempt: No Bearer token found in ${req.method} ${req.url}`);
    return res.status(401).json({ error: 'Unauthorized: No token provided' });
  }

  const token = authHeader.split('Bearer ')[1];
  try {
    const decodedToken = await admin.auth().verifyIdToken(token);
    req.user = decodedToken;
    next();
  } catch (error: any) {
    console.error(`Auth error for ${req.method} ${req.url}:`, error.message);
    res.status(401).json({ error: 'Unauthorized: Invalid token' });
  }
};

const upload = multer({ dest: 'uploads/' });
if (!fs.existsSync('uploads')) {
  fs.mkdirSync('uploads');
}

// Initialize DB
setupCronJobs();

function setupCronJobs() {
  // Auto-sync stocks based on tariff intervals (check every 10 minutes)
  cron.schedule('*/10 * * * *', async () => {
    console.log('Running auto-sync check for stocks...');
    const TARIFF_INTERVALS: Record<string, number> = {
      "Начальный": 360,
      "СТАНДАРТ": 40,
      "ПРО": 20,
      "БИЗНЕС": 10
    };
    
    try {
      const users = await dbAll(firestore, "users", (q) => q.where('auto_sync_enabled_wb', '==', 1).where('auto_sync_enabled_ozon', '==', 1));
      // Note: Firestore doesn't support OR in where easily without multiple queries or composite indexes.
      // For simplicity in migration, we'll fetch all users with auto_sync enabled and filter in memory if needed.
      // But let's try to be more efficient.
      const usersWb = await dbAll(firestore, "users", (q) => q.where('auto_sync_enabled_wb', '==', 1));
      const usersOzon = await dbAll(firestore, "users", (q) => q.where('auto_sync_enabled_ozon', '==', 1));
      
      const userMap = new Map();
      usersWb.forEach(u => userMap.set(u.user_id, u));
      usersOzon.forEach(u => userMap.set(u.user_id, u));
      const allUsers = Array.from(userMap.values());

      const now = new Date().getTime();
      
      for (const user of allUsers) {
        const wbActive = user.auto_sync_enabled_wb === 1 && user.tariff_wb !== 'БЕСПЛАТНЫЙ' && user.subscription_expires_wb && new Date(user.subscription_expires_wb) > new Date();
        const ozonActive = user.auto_sync_enabled_ozon === 1 && user.tariff_ozon !== 'БЕСПЛАТНЫЙ' && user.subscription_expires_ozon && new Date(user.subscription_expires_ozon) > new Date();

        if (!wbActive && !ozonActive) continue;

        const intervalWb = TARIFF_INTERVALS[user.tariff_wb] || 1440;
        const intervalOzon = TARIFF_INTERVALS[user.tariff_ozon] || 1440;
        
        const lastSyncWb = user.last_sync_wb ? new Date(user.last_sync_wb).getTime() : 0;
        const lastSyncOzon = user.last_sync_ozon ? new Date(user.last_sync_ozon).getTime() : 0;
        
        const shouldSyncWb = wbActive && (now - lastSyncWb >= intervalWb * 60 * 1000 || !user.last_sync_wb);
        const shouldSyncOzon = ozonActive && (now - lastSyncOzon >= intervalOzon * 60 * 1000 || !user.last_sync_ozon);

        if (!shouldSyncWb && !shouldSyncOzon) continue;

        console.log(`Auto-syncing stocks for user ${user.user_id} (WB: ${shouldSyncWb}, Ozon: ${shouldSyncOzon})`);
        
        const items = await dbAll(firestore, `users/${user.user_id}/items`, (q) => q.where('is_active', '==', 1));
        if (!items.length) continue;
        
        const simalandApiKey = await getSimalandApiKey();
        const arts = items.map(i => i.art);
        const simaData = await getSimalandDataCombined(arts, simalandApiKey);
        
        const wbPayload = [];
        const ozonPayload = [];
        const updates = [];
        
        for (const item of items) {
          const normalizedArt = String(item.art).split('.')[0];
          let stock = simaData[normalizedArt]?.stock || 0;
          
          if (shouldSyncWb && item.barcode) {
            let stockWb = stock;
            if (stockWb <= (user.min_stock_wb || 10)) stockWb = 0;
            else if (stockWb > 34) stockWb = 34;
            wbPayload.push({ sku: String(item.barcode), amount: stockWb });
          }
          
          if (shouldSyncOzon && item.offer_id) {
            let stockOzon = stock;
            if (stockOzon <= (user.min_stock_ozon || 10)) stockOzon = 0;
            else if (stockOzon > 34) stockOzon = 34;
            ozonPayload.push({ offer_id: String(item.offer_id), amount: stockOzon });
          }
          
          updates.push({ art: item.art, sima_stock: stock, id: item.id });
        }
        
        if (wbPayload.length > 0 && user.wb_api_key && user.warehouse_id) {
          await updateWBStocks(wbPayload, user.warehouse_id, user.wb_api_key);
          await dbRun(firestore, "users", user.user_id, { last_sync_wb: new Date().toISOString() });
        }
        if (ozonPayload.length > 0 && user.ozon_client_id && user.ozon_api_key && user.warehouse_id_ozon) {
          await updateOzonStocks(ozonPayload, user.warehouse_id_ozon, user.ozon_client_id, user.ozon_api_key);
          await dbRun(firestore, "users", user.user_id, { last_sync_ozon: new Date().toISOString() });
        }
        
        const batch = firestore.batch();
        for (const u of updates) {
          const itemRef = firestore.collection(`users/${user.user_id}/items`).doc(u.id);
          batch.update(itemRef, { sima_stock: u.sima_stock });
        }
        await batch.commit();
        
        await firestore.collection(`users/${user.user_id}/logs`).add({
          user_id: user.user_id,
          action: 'АВТО-СИНХРОНИЗАЦИЯ',
          status: 'SUCCESS',
          message: `Остатки обновлены для пользователя ${user.user_id} (WB: ${shouldSyncWb}, Ozon: ${shouldSyncOzon})`,
          timestamp: new Date().toISOString()
        });
      }
    } catch (err: any) {
      console.error('Auto-sync error:', err);
      // Log globally or to a specific user if possible
    }
  });

  // Auto-sync prices every 12 hours
  cron.schedule('0 */12 * * *', async () => {
    console.log('Running auto-sync for prices...');
    try {
      const usersWb = await dbAll(firestore, "users", (q) => q.where('auto_sync_enabled_wb', '==', 1));
      const usersOzon = await dbAll(firestore, "users", (q) => q.where('auto_sync_enabled_ozon', '==', 1));
      
      const userMap = new Map();
      usersWb.forEach(u => userMap.set(u.user_id, u));
      usersOzon.forEach(u => userMap.set(u.user_id, u));
      const allUsers = Array.from(userMap.values());

      for (const user of allUsers) {
        const wbActive = user.auto_sync_enabled_wb === 1 && user.tariff_wb !== 'БЕСПЛАТНЫЙ' && user.subscription_expires_wb && new Date(user.subscription_expires_wb) > new Date();
        const ozonActive = user.auto_sync_enabled_ozon === 1 && user.tariff_ozon !== 'БЕСПЛАТНЫЙ' && user.subscription_expires_ozon && new Date(user.subscription_expires_ozon) > new Date();

        if (!wbActive && !ozonActive) continue;

        const items = await dbAll(firestore, `users/${user.user_id}/items`, (q) => q.where('is_active', '==', 1));
        if (!items.length) continue;
        
        const simalandApiKey = await getSimalandApiKey();
        const arts = items.map(i => i.art);
        
        const simaDataWb = wbActive ? await getSimalandDataCombined(arts, simalandApiKey, user.purchase_price_type_wb) : {};
        const simaDataOzon = ozonActive ? await getSimalandDataCombined(arts, simalandApiKey, user.purchase_price_type_ozon) : {};
        
        const wbPayload = [];
        const ozonPayload = [];
        const priceUpdates = [];
        
        for (const item of items) {
          const normalizedArt = String(item.art).split('.')[0];
          const dataWb = simaDataWb[normalizedArt];
          const dataOzon = simaDataOzon[normalizedArt];
          
          const volume = dataWb?.volume || dataOzon?.volume || 1;
          const simaPrice = dataWb?.price || dataOzon?.price || 0;
          if (simaPrice > 0) {
            priceUpdates.push({ art: item.art, price: simaPrice, id: item.id });
          }

          if (wbActive && dataWb?.price != null) {
            const finalPriceWb = calcFinalPrice(dataWb.price, volume, user.markup_fix_wb, user.markup_percent_wb);
            const nmId = item.art_wb || item.barcode;
            if (nmId) {
              wbPayload.push({
                nmID: parseInt(nmId, 10),
                price: finalPriceWb,
                discount: 0
              });
            }
          }

          if (ozonActive && dataOzon?.price != null) {
            const finalPriceOzon = calcFinalPrice(dataOzon.price, volume, user.markup_fix_ozon, user.markup_percent_ozon);
            if (item.offer_id) {
              ozonPayload.push({
                offer_id: String(item.offer_id),
                price: String(finalPriceOzon),
                currency_code: "RUB",
                old_price: "0",
                min_price: "0"
              });
            }
          }
        }
        
        if (wbPayload.length > 0 && user.wb_api_key) {
          await updateWBPrices(wbPayload, user.wb_api_key);
        }
        if (ozonPayload.length > 0 && user.ozon_client_id && user.ozon_api_key) {
          await updateOzonPrices(ozonPayload, user.ozon_client_id, user.ozon_api_key);
        }

        const batch = firestore.batch();
        for (const p of priceUpdates) {
          const itemRef = firestore.collection(`users/${user.user_id}/items`).doc(p.id);
          batch.update(itemRef, { sima_price: p.price });
        }
        await batch.commit();
        
        if (wbPayload.length > 0 || ozonPayload.length > 0) {
          await firestore.collection(`users/${user.user_id}/logs`).add({
            user_id: user.user_id,
            action: 'АВТО-ОБНОВЛЕНИЕ ЦЕН',
            status: 'SUCCESS',
            message: `Цены обновлены для пользователя ${user.user_id}`,
            timestamp: new Date().toISOString()
          });
        }
      }
    } catch (err: any) {
      console.error('Auto-sync prices error:', err);
    }
  });

  // Check subscriptions every day at midnight
  cron.schedule('0 0 * * *', async () => {
    console.log('Checking expired subscriptions...');
    try {
      const users = await dbAll(firestore, "users");
      for (const user of users) {
        const wbExpired = user.tariff_wb !== 'БЕСПЛАТНЫЙ' && user.subscription_expires_wb && new Date(user.subscription_expires_wb) < new Date() && user.stock_reset_done_wb === 0;
        const ozonExpired = user.tariff_ozon !== 'БЕСПЛАТНЫЙ' && user.subscription_expires_ozon && new Date(user.subscription_expires_ozon) < new Date() && user.stock_reset_done_ozon === 0;

        if (!wbExpired && !ozonExpired) continue;

        const items = await dbAll(firestore, `users/${user.user_id}/items`);
        if (!items.length) continue;
        
        const wbPayload = [];
        const ozonPayload = [];
        for (const item of items) {
          if (wbExpired && item.barcode) {
            wbPayload.push({ sku: String(item.barcode), amount: 0 });
          }
          if (ozonExpired && item.offer_id) {
            ozonPayload.push({ offer_id: String(item.offer_id), amount: 0 });
          }
        }
        
        if (wbPayload.length > 0 && user.wb_api_key && user.warehouse_id) {
          await updateWBStocks(wbPayload, user.warehouse_id, user.wb_api_key);
        }
        if (ozonPayload.length > 0 && user.ozon_client_id && user.ozon_api_key && user.warehouse_id_ozon) {
          await updateOzonStocks(ozonPayload, user.warehouse_id_ozon, user.ozon_client_id, user.ozon_api_key);
        }
        
        const userUpdate: any = {};
        if (wbExpired) {
          userUpdate.tariff_wb = 'БЕСПЛАТНЫЙ';
          userUpdate.stock_reset_done_wb = 1;
        }
        if (ozonExpired) {
          userUpdate.tariff_ozon = 'БЕСПЛАТНЫЙ';
          userUpdate.stock_reset_done_ozon = 1;
        }
        await dbRun(firestore, "users", user.user_id, userUpdate);
        
        await firestore.collection(`users/${user.user_id}/logs`).add({
          user_id: user.user_id,
          action: 'СБРОС ОСТАТКОВ',
          status: 'SUCCESS',
          message: `Остатки обнулены для пользователя ${user.user_id} (истек тариф WB: ${wbExpired}, Ozon: ${ozonExpired})`,
          timestamp: new Date().toISOString()
        });
      }
    } catch (err: any) {
      console.error('Subscription check error:', err);
    }
  });
}

async function getOrCreateUser(userId: string, email?: string) {
  let user = await dbGet(firestore, 'users', userId);
  if (!user) {
    const newUser = {
      user_id: userId,
      tariff_wb: 'БЕСПЛАТНЫЙ',
      tariff_ozon: 'БЕСПЛАТНЫЙ',
      email: email || null,
      markup_fix_wb: 20,
      markup_percent_wb: 2,
      purchase_price_type_wb: 'обычная',
      min_stock_wb: 10,
      auto_sync_enabled_wb: 1,
      markup_fix_ozon: 20,
      markup_percent_ozon: 2,
      purchase_price_type_ozon: 'обычная',
      min_stock_ozon: 10,
      auto_sync_enabled_ozon: 1,
      stock_reset_done_wb: 0,
      stock_reset_done_ozon: 0
    };
    await dbRun(firestore, 'users', userId, newUser);
    user = newUser;
  } else if (email && user.email !== email) {
    await dbRun(firestore, 'users', userId, { email });
    user.email = email;
  }
  return user;
}

async function getSimalandApiKey() {
  try {
    const row = await dbGet(firestore, "global_settings", 'SIMALAND_API_KEY');
    if (row && row.value) return row.value;
  } catch (e) {}
  return process.env.SIMALAND_API_KEY;
}

// API Routes

const isAdmin = (req: any, res: any, next: any) => {
  if (req.user && req.user.email === 'xxoxc1122@gmail.com') {
    next();
  } else {
    res.status(403).json({ error: 'Forbidden: Admin access required' });
  }
};

app.get('/api/admin/stats', authMiddleware, isAdmin, async (req: any, res) => {
  try {
    const totalUsers = (await firestore.collection('users').count().get()).data().count;
    const totalItems = (await firestore.collectionGroup('items').count().get()).data().count;
    const activePromos = (await firestore.collection('promo_codes').where('is_used', '==', 0).count().get()).data().count;
    const usedPromos = (await firestore.collection('promo_codes').where('is_used', '==', 1).count().get()).data().count;
    
    res.json({ totalUsers, totalItems, activePromos, usedPromos });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/users', authMiddleware, isAdmin, async (req: any, res) => {
  try {
    const users = await dbAll(firestore, 'users');
    
    const enrichedUsers = await Promise.all(users.map(async (u) => {
      const itemsCount = (await firestore.collection(`users/${u.user_id}/items`).count().get()).data().count;
      return {
        ...u,
        email: u.email || 'unknown',
        itemsCount
      };
    }));

    res.json(enrichedUsers);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/promo', authMiddleware, isAdmin, async (req: any, res) => {
  try {
    const { tariff, days, platform } = req.body;
    if (!tariff || !days) return res.status(400).json({ error: 'Missing tariff or days' });
    
    const code = Math.random().toString(36).substring(2, 10).toUpperCase();
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + parseInt(days, 10));
    const expiresAtStr = expiresAt.toISOString();

    await dbRun(firestore, 'promo_codes', code, { code, tariff, platform: platform || 'wb', expires_at: expiresAtStr, is_used: 0 });
    
    res.json({ code, tariff, platform: platform || 'wb', expiresAt: expiresAtStr });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/promos', authMiddleware, isAdmin, async (req: any, res) => {
  try {
    const promos = await dbAll(firestore, 'promo_codes', (q) => q.orderBy('expires_at', 'desc'));
    res.json(promos);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/settings', authMiddleware, isAdmin, async (req: any, res) => {
  try {
    const row = await dbGet(firestore, "global_settings", 'SIMALAND_API_KEY');
    res.json({ simalandApiKey: row ? row.value : '' });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/settings', authMiddleware, isAdmin, async (req: any, res) => {
  try {
    const { simalandApiKey } = req.body;
    await dbRun(firestore, "global_settings", 'SIMALAND_API_KEY', { key: 'SIMALAND_API_KEY', value: simalandApiKey });
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/test-simaland', authMiddleware, isAdmin, async (req: any, res) => {
  try {
    const { simalandApiKey } = req.body;
    if (!simalandApiKey) return res.status(400).json({ error: 'API ключ не указан' });

    // Test with a known item or just a general API call
    const url = 'https://www.sima-land.ru/api/v3/item/?limit=1';
    const response = await fetch(url, {
      headers: { 'x-api-key': simalandApiKey, 'Accept': 'application/json' }
    });

    if (response.ok) {
      res.json({ success: true });
    } else {
      const text = await response.text();
      res.status(response.status).json({ error: `Ошибка API Sima-Land (${response.status}): ${text.substring(0, 100)}` });
    }
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/dashboard', authMiddleware, async (req: any, res) => {
  const userId = req.user.uid;
  const { platform } = req.query;
  try {
    const user = await getOrCreateUser(userId, req.user?.email || req.user?.uid);
    
    const items = await dbAll(firestore, `users/${userId}/items`);
    
    let filteredItems = items;
    if (platform === 'wb') {
      filteredItems = items.filter(i => i.barcode || i.art_wb);
    } else if (platform === 'ozon') {
      filteredItems = items.filter(i => i.offer_id);
    }

    const totalItems = filteredItems.length;
    const withStock = filteredItems.filter(i => (i.last_stock || 0) > 0).length;
    const wbItems = items.filter(i => i.barcode || i.art_wb).length;
    const ozonItems = items.filter(i => i.offer_id).length;

    res.json({
      user: user || {},
      stats: {
        totalItems,
        withStock,
        outOfStock: totalItems - withStock,
        wbItems,
        ozonItems
      }
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/items', authMiddleware, async (req: any, res) => {
  const userId = req.user.uid;
  const { platform, page = 1, limit = 50, search = '', filter = 'all', minPrice, maxPrice, minStock, maxStock } = req.query;
  
  try {
    let items = await dbAll(firestore, `users/${userId}/items`);
    
    if (platform === 'wb') {
      items = items.filter(i => i.barcode || i.art_wb);
    } else if (platform === 'ozon') {
      items = items.filter(i => i.offer_id);
    }
    
    if (search) {
      const s = String(search).toLowerCase();
      items = items.filter(i => 
        String(i.art).toLowerCase().includes(s) || 
        String(i.barcode || '').toLowerCase().includes(s) || 
        String(i.offer_id || '').toLowerCase().includes(s)
      );
    }
    
    if (filter === 'active') items = items.filter(i => i.is_active === 1);
    else if (filter === 'inactive') items = items.filter(i => i.is_active === 0);
    else if (filter === 'stock') items = items.filter(i => (i.sima_stock || 0) > 0);
    else if (filter === 'nostock') items = items.filter(i => (i.sima_stock || 0) === 0);
    
    if (minPrice) items = items.filter(i => (i.sima_price || 0) >= Number(minPrice));
    if (maxPrice) items = items.filter(i => (i.sima_price || 0) <= Number(maxPrice));
    if (minStock) items = items.filter(i => (i.sima_stock || 0) >= Number(minStock));
    if (maxStock) items = items.filter(i => (i.sima_stock || 0) <= Number(maxStock));

    const total = items.length;
    const startIndex = (Number(page) - 1) * Number(limit);
    const paginatedItems = items.slice(startIndex, startIndex + Number(limit));
    
    res.json({
      items: paginatedItems,
      total,
      page: Number(page),
      totalPages: Math.ceil(total / Number(limit))
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/items/:art', authMiddleware, async (req: any, res) => {
  const userId = req.user.uid;
  const { art } = req.params;
  try {
    const itemRef = firestore.doc(`users/${userId}/items/${art}`);
    const doc = await itemRef.get();
    if (!doc.exists) {
      return res.status(404).json({ error: 'Товар не найден' });
    }
    await itemRef.delete();
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/items/:art/toggle', authMiddleware, async (req: any, res) => {
  const userId = req.user.uid;
  const { art } = req.params;
  try {
    const itemRef = firestore.doc(`users/${userId}/items/${art}`);
    const doc = await itemRef.get();
    if (!doc.exists) {
      return res.status(404).json({ error: 'Товар не найден' });
    }
    const currentStatus = doc.data()?.is_active ?? 1;
    await itemRef.update({ is_active: 1 - currentStatus });
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/settings', authMiddleware, async (req: any, res) => {
  const userId = req.user.uid;
  try {
    const user = await getOrCreateUser(userId, req.user?.email || req.user?.uid);
    res.json(user || {});
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/settings', authMiddleware, async (req: any, res) => {
  const userId = req.user.uid;
  const { 
    wb_api_key, warehouse_id, 
    ozon_client_id, ozon_api_key, warehouse_id_ozon,
    markup_fix_wb, markup_percent_wb, purchase_price_type_wb, min_stock_wb, auto_sync_enabled_wb,
    markup_fix_ozon, markup_percent_ozon, purchase_price_type_ozon, min_stock_ozon, auto_sync_enabled_ozon
  } = req.body;
  
  try {
    await getOrCreateUser(userId, req.user?.email || req.user?.uid);
    const updateData: any = {};
    if (wb_api_key !== undefined) updateData.wb_api_key = wb_api_key;
    if (warehouse_id !== undefined) updateData.warehouse_id = warehouse_id;
    if (ozon_client_id !== undefined) updateData.ozon_client_id = ozon_client_id;
    if (ozon_api_key !== undefined) updateData.ozon_api_key = ozon_api_key;
    if (warehouse_id_ozon !== undefined) updateData.warehouse_id_ozon = warehouse_id_ozon;
    if (markup_fix_wb !== undefined) updateData.markup_fix_wb = markup_fix_wb;
    if (markup_percent_wb !== undefined) updateData.markup_percent_wb = markup_percent_wb;
    if (purchase_price_type_wb !== undefined) updateData.purchase_price_type_wb = purchase_price_type_wb;
    if (min_stock_wb !== undefined) updateData.min_stock_wb = min_stock_wb;
    if (auto_sync_enabled_wb !== undefined) updateData.auto_sync_enabled_wb = auto_sync_enabled_wb;
    if (markup_fix_ozon !== undefined) updateData.markup_fix_ozon = markup_fix_ozon;
    if (markup_percent_ozon !== undefined) updateData.markup_percent_ozon = markup_percent_ozon;
    if (purchase_price_type_ozon !== undefined) updateData.purchase_price_type_ozon = purchase_price_type_ozon;
    if (min_stock_ozon !== undefined) updateData.min_stock_ozon = min_stock_ozon;
    if (auto_sync_enabled_ozon !== undefined) updateData.auto_sync_enabled_ozon = auto_sync_enabled_ozon;

    await dbRun(firestore, 'users', userId, updateData);
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/logs', authMiddleware, async (req: any, res) => {
  const userId = req.user.uid;
  try {
    const rows = await dbAll(firestore, `users/${userId}/logs`, (q) => q.orderBy('timestamp', 'desc').limit(50));
    res.json(rows);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/promo/activate', authMiddleware, async (req: any, res) => {
  const { code, platform } = req.body;
  const userId = req.user.uid;
  
  if (!platform || (platform !== 'wb' && platform !== 'ozon')) {
    return res.status(400).json({ error: 'Не указана площадка (wb или ozon)' });
  }
  
  try {
    const promo = await dbGet(firestore, 'promo_codes', code.toUpperCase());
    if (!promo) return res.status(400).json({ error: 'Промокод не найден' });
    if (promo.is_used) return res.status(400).json({ error: 'Промокод уже использован' });
    if (new Date(promo.expires_at) < new Date()) return res.status(400).json({ error: 'Промокод просрочен' });
    
    await getOrCreateUser(userId, req.user?.email || req.user?.uid);
    
    const tariffCol = platform === 'wb' ? 'tariff_wb' : 'tariff_ozon';
    const expiresCol = platform === 'wb' ? 'subscription_expires_wb' : 'subscription_expires_ozon';
    const resetCol = platform === 'wb' ? 'stock_reset_done_wb' : 'stock_reset_done_ozon';

    await firestore.runTransaction(async (t) => {
      const userRef = firestore.doc(`users/${userId}`);
      const promoRef = firestore.doc(`promo_codes/${promo.code}`);
      
      t.update(userRef, {
        [tariffCol]: promo.tariff,
        [expiresCol]: promo.expires_at,
        [resetCol]: 0
      });
      t.update(promoRef, { is_used: 1 });
    });
    
    res.json({ success: true, tariff: promo.tariff, expires_at: promo.expires_at, platform });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Sync endpoints
app.post('/api/sync/stocks', authMiddleware, async (req: any, res) => {
  const userId = req.user.uid;
  try {
    const user = await getOrCreateUser(userId, req.user?.email || req.user?.uid);
    if (!user || !user.wb_api_key || !user.warehouse_id) {
      return res.status(400).json({ error: 'Не настроен API-ключ WB или ID склада' });
    }

    const items = await dbAll(firestore, `users/${userId}/items`, (q) => q.where('is_active', '==', 1));
    if (!items.length) return res.status(400).json({ error: 'Нет активных товаров для синхронизации' });

    const simalandApiKey = await getSimalandApiKey();
    const arts = items.map(i => i.art);
    const simaData = await getSimalandDataCombined(arts, simalandApiKey);

    const wbPayload = [];
    const updates = [];

    for (const item of items) {
      const normalizedArt = String(item.art).split('.')[0];
      let stock = simaData[normalizedArt]?.stock || 0;
      if (stock <= (user.min_stock_wb || 10)) stock = 0;
      else if (stock > 34) stock = 34;

      if (item.barcode) {
        wbPayload.push({ sku: String(item.barcode), amount: stock });
      }
      updates.push({ art: item.art, stock, sima_stock: stock });
    }

    if (wbPayload.length > 0) {
      await updateWBStocks(wbPayload, user.warehouse_id, user.wb_api_key);
    }

    const batch = firestore.batch();
    for (const u of updates) {
      const itemRef = firestore.doc(`users/${userId}/items/${u.art}`);
      batch.update(itemRef, { last_stock: u.stock, sima_stock: u.sima_stock });
    }
    await batch.commit();

    await dbRun(firestore, "users", userId, { last_sync: new Date().toISOString() });
    await firestore.collection('logs').add({
      user_id: userId,
      action: 'РУЧНАЯ СИНХРОНИЗАЦИЯ',
      status: 'SUCCESS',
      message: `Остатки успешно обновлены для ${wbPayload.length} товаров`,
      created_at: new Date().toISOString()
    });

    res.json({ success: true, message: `Остатки успешно обновлены (${wbPayload.length} шт)` });
  } catch (err: any) {
    await firestore.collection('logs').add({
      user_id: userId,
      action: 'РУЧНАЯ СИНХРОНИЗАЦИЯ',
      status: 'ERROR',
      message: err.message,
      created_at: new Date().toISOString()
    });
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/sync/prices', authMiddleware, async (req: any, res) => {
  const userId = req.user.uid;
  try {
    const user = await getOrCreateUser(userId, req.user?.email || req.user?.uid);
    if (!user || !user.wb_api_key) {
      return res.status(400).json({ error: 'Не настроен API-ключ WB' });
    }

    const items = await dbAll(firestore, `users/${userId}/items`, (q) => q.where('is_active', '==', 1));
    if (!items.length) return res.status(400).json({ error: 'Нет активных товаров для синхронизации' });

    const simalandApiKey = await getSimalandApiKey();
    const arts = items.map(i => i.art);

    const simaData = await getSimalandDataCombined(arts, simalandApiKey, user.purchase_price_type_wb);

    const wbPayload = [];
    const priceUpdates = [];

    for (const item of items) {
      const normalizedArt = String(item.art).split('.')[0];
      const itemData = simaData[normalizedArt];
      if (!itemData || itemData.price == null) continue;

      priceUpdates.push({ art: item.art, price: itemData.price });
      const volume = itemData.volume || 1;
      const finalPrice = calcFinalPrice(itemData.price, volume, user.markup_fix_wb, user.markup_percent_wb);

      const nmId = item.art_wb || item.barcode;
      if (nmId) {
        wbPayload.push({
          nmID: parseInt(nmId, 10),
          price: finalPrice,
          discount: 0
        });
      }
    }

    if (wbPayload.length === 0) {
      throw new Error('Нет валидных данных для отправки цен на WB');
    }

    await updateWBPrices(wbPayload, user.wb_api_key);

    const batch = firestore.batch();
    for (const p of priceUpdates) {
      const itemRef = firestore.doc(`users/${userId}/items/${p.art}`);
      batch.update(itemRef, { sima_price: p.price });
    }
    await batch.commit();

    await firestore.collection('logs').add({
      user_id: userId,
      action: 'ОБНОВЛЕНИЕ ЦЕН',
      status: 'SUCCESS',
      message: `Цены успешно обновлены для ${wbPayload.length} товаров`,
      created_at: new Date().toISOString()
    });

    res.json({ success: true, message: `Цены успешно обновлены (${wbPayload.length} шт)` });
  } catch (err: any) {
    await firestore.collection('logs').add({
      user_id: userId,
      action: 'ОБНОВЛЕНИЕ ЦЕН',
      status: 'ERROR',
      message: err.message,
      created_at: new Date().toISOString()
    });
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/sync/ozon/stocks', authMiddleware, async (req: any, res) => {
  const userId = req.user.uid;
  try {
    const user = await getOrCreateUser(userId, req.user?.email || req.user?.uid);
    if (!user || !user.ozon_client_id || !user.ozon_api_key || !user.warehouse_id_ozon) {
      return res.status(400).json({ error: 'Не настроены API-ключи Ozon или ID склада' });
    }

    const items = await dbAll(firestore, `users/${userId}/items`, (q) => q.where('is_active', '==', 1));
    const activeItems = items.filter(i => i.offer_id);
    if (!activeItems.length) return res.status(400).json({ error: 'Нет активных товаров с offer_id для синхронизации' });

    const simalandApiKey = await getSimalandApiKey();
    const arts = activeItems.map(i => i.art);
    const simaData = await getSimalandDataCombined(arts, simalandApiKey);

    const ozonPayload = [];
    const updates = [];

    for (const item of activeItems) {
      const normalizedArt = String(item.art).split('.')[0];
      let stock = simaData[normalizedArt]?.stock || 0;
      if (stock <= (user.min_stock_ozon || 10)) stock = 0;
      else if (stock > 34) stock = 34;

      ozonPayload.push({ offer_id: String(item.offer_id), amount: stock });
      updates.push({ art: item.art, stock, sima_stock: stock });
    }

    if (ozonPayload.length > 0) {
      await updateOzonStocks(ozonPayload, user.warehouse_id_ozon, user.ozon_client_id, user.ozon_api_key);
    }

    const batch = firestore.batch();
    for (const u of updates) {
      const itemRef = firestore.doc(`users/${userId}/items/${u.art}`);
      batch.update(itemRef, { last_stock: u.stock, sima_stock: u.sima_stock });
    }
    await batch.commit();

    await dbRun(firestore, 'users', userId, { last_sync: new Date().toISOString() });
    await firestore.collection('logs').add({
      user_id: userId,
      action: 'РУЧНАЯ СИНХРОНИЗАЦИЯ OZON',
      status: 'SUCCESS',
      message: `Остатки успешно обновлены для ${ozonPayload.length} товаров`,
      created_at: new Date().toISOString()
    });

    res.json({ success: true, message: `Остатки Ozon успешно обновлены (${ozonPayload.length} шт)` });
  } catch (err: any) {
    await firestore.collection('logs').add({
      user_id: userId,
      action: 'РУЧНАЯ СИНХРОНИЗАЦИЯ OZON',
      status: 'ERROR',
      message: err.message,
      created_at: new Date().toISOString()
    });
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/sync/ozon/prices', authMiddleware, async (req: any, res) => {
  const userId = req.user.uid;
  try {
    const user = await getOrCreateUser(userId, req.user?.email || req.user?.uid);
    if (!user || !user.ozon_client_id || !user.ozon_api_key) {
      return res.status(400).json({ error: 'Не настроены API-ключи Ozon' });
    }

    const items = await dbAll(firestore, `users/${userId}/items`);
    const activeItems = items.filter(i => i.offer_id);
    if (!activeItems.length) return res.status(400).json({ error: 'Нет товаров с offer_id для синхронизации' });

    const simalandApiKey = await getSimalandApiKey();
    const arts = activeItems.map(i => i.art);

    const simaData = await getSimalandDataCombined(arts, simalandApiKey, user.purchase_price_type_ozon);

    const ozonPayload = [];
    const ozonPriceUpdates = [];

    for (const item of activeItems) {
      const normalizedArt = String(item.art).split('.')[0];
      const itemData = simaData[normalizedArt];
      if (!itemData || itemData.price == null) continue;

      const volume = itemData.volume || 1;
      const finalPrice = calcFinalPrice(itemData.price, volume, user.markup_fix_ozon, user.markup_percent_ozon);

      ozonPayload.push({
        offer_id: String(item.offer_id),
        price: String(finalPrice),
        currency_code: "RUB",
        old_price: "0",
        min_price: "0"
      });
      ozonPriceUpdates.push({ art: item.art, price: itemData.price });
    }

    if (ozonPayload.length === 0) {
      throw new Error('Нет валидных данных для отправки цен на Ozon');
    }

    await updateOzonPrices(ozonPayload, user.ozon_client_id, user.ozon_api_key);

    const batch = firestore.batch();
    for (const p of ozonPriceUpdates) {
      const itemRef = firestore.doc(`users/${userId}/items/${p.art}`);
      batch.update(itemRef, { sima_price: p.price });
    }
    await batch.commit();

    await dbRun(firestore, 'users', userId, { last_sync_prices: new Date().toISOString() });
    await firestore.collection('logs').add({
      user_id: userId,
      action: 'ОБНОВЛЕНИЕ ЦЕН OZON',
      status: 'SUCCESS',
      message: `Цены Ozon успешно обновлены для ${ozonPayload.length} товаров`,
      created_at: new Date().toISOString()
    });

    res.json({ success: true, message: `Цены Ozon успешно обновлены (${ozonPayload.length} шт)` });
  } catch (err: any) {
    await firestore.collection('logs').add({
      user_id: userId,
      action: 'ОБНОВЛЕНИЕ ЦЕН OZON',
      status: 'ERROR',
      message: err.message,
      created_at: new Date().toISOString()
    });
    res.status(500).json({ error: err.message });
  }
});

// File upload
app.post('/api/files/upload', authMiddleware, upload.single('file'), async (req: any, res) => {
  if (!req.file) return res.status(400).json({ error: 'Файл не загружен' });
  
  const { platform } = req.query;
  if (!platform) {
    if (req.file.path) fs.unlinkSync(req.file.path);
    return res.status(400).json({ error: 'Не указана площадка' });
  }

  const userId = req.user.uid;
  try {
    let workbook;
    try {
      workbook = xlsx.readFile(req.file.path);
    } catch (e: any) {
      throw new Error(`Ошибка чтения Excel файла: ${e.message}`);
    }

    const sheetName = workbook.SheetNames[0];
    if (!sheetName) throw new Error('Excel файл пуст (нет листов)');

    const worksheet = workbook.Sheets[sheetName];
    const rawData = xlsx.utils.sheet_to_json(worksheet);
    
    if (!Array.isArray(rawData) || rawData.length === 0) {
      throw new Error('В файле не найдено данных для импорта');
    }

    // Normalize keys to lowercase and handle common variations (Cyrillic and English)
    const data = rawData.map((row: any) => {
      const newRow: any = {};
      Object.keys(row).forEach(key => {
        const lowerKey = key.toLowerCase().trim();
        if (lowerKey === 'art' || lowerKey === 'артикул') newRow.art = row[key];
        else if (lowerKey === 'barcode' || lowerKey === 'баркод' || lowerKey === 'штрихкод') newRow.barcode = row[key];
        else if (lowerKey === 'art_wb' || lowerKey === 'артикул wb') newRow.art_wb = row[key];
        else if (lowerKey === 'offer_id' || lowerKey === 'offer id' || lowerKey === 'артикул ozon') newRow.offer_id = row[key];
        else newRow[key] = row[key];
      });
      return newRow;
    });

    // Validate data structure
    const firstRow: any = data[0];
    if (!firstRow.art || (!firstRow.barcode && !firstRow.offer_id && !firstRow.art_wb)) {
      throw new Error('Неверный формат файла. Обязательные колонки: art (Артикул) и barcode (Баркод) для WB, или offer_id (Артикул Ozon) для Ozon.');
    }

    await getOrCreateUser(userId, req.user?.email || req.user?.uid);
    
    const itemsRef = firestore.collection(`users/${userId}/items`);
    const existingItemsSnap = await itemsRef.get();
    const existingItems = new Map();
    existingItemsSnap.forEach(doc => existingItems.set(doc.id, doc.data()));

    let count = 0;
    await firestore.runTransaction(async (transaction) => {
      // Platform-specific cleanup in memory first, then update
      for (const [art, itemData] of existingItems.entries()) {
        const itemRef = itemsRef.doc(art);
        if (platform === 'wb') {
          const updated = { ...itemData, barcode: null, art_wb: null };
          if (!updated.offer_id) {
            transaction.delete(itemRef);
          } else {
            transaction.update(itemRef, { barcode: admin.firestore.FieldValue.delete(), art_wb: admin.firestore.FieldValue.delete() });
          }
        } else if (platform === 'ozon') {
          const updated = { ...itemData, offer_id: null };
          if (!updated.barcode && !updated.art_wb) {
            transaction.delete(itemRef);
          } else {
            transaction.update(itemRef, { offer_id: admin.firestore.FieldValue.delete() });
          }
        }
      }

      // Process new data
      for (const row of data) {
        if (row.art && (row.barcode || row.offer_id || row.art_wb)) {
          const art = String(row.art).split('.')[0];
          const barcode = row.barcode ? String(row.barcode).split('.')[0] : null;
          const art_wb = row.art_wb ? String(row.art_wb).split('.')[0] : null;
          const offer_id = row.offer_id ? String(row.offer_id) : null;

          const itemRef = itemsRef.doc(art);
          const updateData: any = { art };
          if (platform === 'wb') {
            if (barcode) updateData.barcode = barcode;
            if (art_wb) updateData.art_wb = art_wb;
          } else if (platform === 'ozon') {
            if (offer_id) updateData.offer_id = offer_id;
          }
          
          transaction.set(itemRef, updateData, { merge: true });
          count++;
        }
      }
    });

    if (req.file && req.file.path) fs.unlinkSync(req.file.path); // Clean up
    
    // Fetch initial Sima-Land data for these items in background
    (async () => {
      try {
        const simalandApiKey = await getSimalandApiKey();
        const user = await getOrCreateUser(userId);
        const items = await dbAll(firestore, `users/${userId}/items`);
        const arts = items.map(i => i.art);
        
        if (arts.length > 0) {
          const simaData = await getSimalandDataCombined(arts, simalandApiKey, user.purchase_price_type_wb || 'обычная');
          
          const batch = firestore.batch();
          for (const art of arts) {
            const data = simaData[art];
            const stock = data?.stock || 0;
            const price = data?.price || 0;
            const itemRef = firestore.doc(`users/${userId}/items/${art}`);
            batch.update(itemRef, { sima_stock: stock, sima_price: price });
          }
          await batch.commit();
          
          console.log(`Initial Sima-Land data fetched for ${arts.length} items for user ${userId}`);
        }
      } catch (e) {
        console.error('Error fetching initial Sima-Land data after upload:', e);
      }
    })();
    
    res.json({ success: true, count });
  } catch (err: any) {
    if (req.file && req.file.path && fs.existsSync(req.file.path)) {
      fs.unlinkSync(req.file.path);
    }
    console.error('Upload error:', err);
    res.status(500).json({ error: err.message || 'Ошибка при обработке файла' });
  }
});

app.get('/api/files/download', authMiddleware, async (req: any, res) => {
  const userId = req.user.uid;
  const { platform } = req.query;
  try {
    let items = await dbAll(firestore, `users/${userId}/items`);
    
    if (platform === 'wb') {
      items = items.filter(i => i.barcode || i.art_wb);
    } else if (platform === 'ozon') {
      items = items.filter(i => i.offer_id);
    }

    const rows = items.map(i => ({
      art: i.art,
      barcode: i.barcode || '',
      art_wb: i.art_wb || '',
      offer_id: i.offer_id || '',
      last_stock: i.last_stock || 0
    }));
    
    const worksheet = xlsx.utils.json_to_sheet(rows);
    const workbook = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(workbook, worksheet, 'Items');
    
    const buffer = xlsx.write(workbook, { type: 'buffer', bookType: 'xlsx' });
    
    const filename = platform ? `items_${platform}.xlsx` : 'items.xlsx';
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buffer);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Generate promo code (admin only in real app)
app.post('/api/promo/generate', async (req, res) => {
  const { tariff, days } = req.body;
  const code = Math.random().toString(36).substring(2, 10).toUpperCase();
  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + (days || 30));
  
  const expiresStr = expiresAt.toISOString();
  
  try {
    await firestore.collection('promo_codes').doc(code).set({
      code,
      tariff,
      expires_at: expiresStr,
      created_at: new Date().toISOString()
    });
    res.json({ code, expires_at: expiresStr, tariff });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Global error handler
app.use((err: any, req: any, res: any, next: any) => {
  console.error('Unhandled Error:', err);
  res.status(err.status || 500).json({ 
    error: err.message || 'Внутренняя ошибка сервера',
    details: process.env.NODE_ENV === 'development' ? err.stack : undefined
  });
});

async function startServer() {
  console.log('Starting server initialization...');
  try {
    if (process.env.NODE_ENV !== "production") {
      console.log('Development mode: Initializing Vite...');
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: "spa",
      });
      console.log('Vite middleware created');
      
      // API 404 handler - must be after all API routes but before SPA fallback
      app.all('/api/*', (req, res) => {
        res.status(404).json({ error: `API route not found: ${req.method} ${req.url}` });
      });

      app.use(vite.middlewares);
    } else {
      console.log('Production mode: Serving static files...');
      const distPath = path.join(process.cwd(), 'dist');
      app.use(express.static(distPath));
      
      // API 404 handler - must be after all API routes but before SPA fallback
      app.all('/api/*', (req, res) => {
        res.status(404).json({ error: `API route not found: ${req.method} ${req.url}` });
      });

      app.get('*', (req, res) => {
        res.sendFile(path.join(distPath, 'index.html'));
      });
    }

    app.listen(PORT, "0.0.0.0", () => {
      console.log(`Server running on http://localhost:${PORT}`);
    });
  } catch (err) {
    console.error('CRITICAL: Failed to start server:', err);
    process.exit(1);
  }
}

process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err);
  process.exit(1);
});

startServer();
