import express from 'express';
import path from 'path';
import fs from 'fs';
import { createServer as createViteServer } from 'vite';
import multer from 'multer';
import { requireAuth, AuthRequest } from './src/middleware/auth.ts';
import { getOrCreateUser, getUser } from './src/db/users.ts';
import { db } from './src/db/index.ts';
import { cleaningJobs, users, notifications } from './src/db/schema.ts';
import { eq, and, desc } from 'drizzle-orm';

const uploadDir = path.join(process.cwd(), 'uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, uploadDir);
  },
  filename: function (req, file, cb) {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
    cb(null, uniqueSuffix + '-' + file.originalname);
  }
});
const upload = multer({ storage: storage });

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(express.json());
  app.use('/uploads', express.static(uploadDir));

  // Auth: Sync Firebase user to Postgres
  app.post('/api/auth/sync', requireAuth, async (req: AuthRequest, res) => {
    try {
      const { role, name, phone, areaServed } = req.body;
      const uid = req.user!.uid;
      const email = req.user!.email || '';

      const user = await getOrCreateUser(uid, email, role || 'donor', name || '', phone || '', areaServed || null);
      res.json(user);
    } catch (error: any) {
      console.error('Sync error:', error);
      res.status(500).json({ error: 'Failed to sync user' });
    }
  });

  // Get current user profile
  app.get('/api/users/me', requireAuth, async (req: AuthRequest, res) => {
    try {
      const uid = req.user!.uid;
      const user = await getUser(uid);
      if (!user) {
        res.status(404).json({ error: 'User not found' });
        return;
      }
      res.json(user);
    } catch (error: any) {
      console.error('Fetch user error:', error);
      res.status(500).json({ error: 'Failed to fetch user' });
    }
  });

  // Get all cleaners (verified)
  app.get('/api/cleaners', requireAuth, async (req: AuthRequest, res) => {
    try {
      const allCleaners = await db.select().from(users).where(eq(users.role, 'cleaner'));
      res.json(allCleaners);
    } catch (error: any) {
      console.error('Fetch cleaners error:', error);
      res.status(500).json({ error: 'Failed to fetch cleaners' });
    }
  });

  // Create a job request
  app.post('/api/jobs', requireAuth, async (req: AuthRequest, res) => {
    try {
      const { cleanerId, location } = req.body;
      const uid = req.user!.uid;
      const donor = await getUser(uid);
      if (!donor) return res.status(404).json({ error: 'Donor not found' });

      const newJob = await db.insert(cleaningJobs).values({
        cleanerId,
        donorId: donor.id,
        location,
        status: 'requested'
      }).returning();
      
      // Notify cleaner
      await db.insert(notifications).values({
        userId: cleanerId,
        message: `New job request from ${donor.name} at ${location}`
      });

      res.json(newJob[0]);
    } catch (error: any) {
      res.status(500).json({ error: 'Failed to create job' });
    }
  });

  // Get jobs for the logged in user
  app.get('/api/jobs', requireAuth, async (req: AuthRequest, res) => {
    try {
      const uid = req.user!.uid;
      const user = await getUser(uid);
      if (!user) return res.status(404).json({ error: 'User not found' });

      let jobs;
      if (user.role === 'cleaner') {
        jobs = await db.select().from(cleaningJobs).where(eq(cleaningJobs.cleanerId, user.id)).orderBy(desc(cleaningJobs.createdAt));
      } else {
        jobs = await db.select().from(cleaningJobs).where(eq(cleaningJobs.donorId, user.id)).orderBy(desc(cleaningJobs.createdAt));
      }
      res.json(jobs);
    } catch (error: any) {
      res.status(500).json({ error: 'Failed to fetch jobs' });
    }
  });

  // Update job status
  app.patch('/api/jobs/:id/status', requireAuth, async (req: AuthRequest, res) => {
    try {
      const { status } = req.body; // 'accepted', 'in_progress'
      const jobId = parseInt(req.params.id);
      
      const updated = await db.update(cleaningJobs)
        .set({ status })
        .where(eq(cleaningJobs.id, jobId))
        .returning();

      if (updated.length > 0) {
        // Notify donor
        await db.insert(notifications).values({
          userId: updated[0].donorId,
          message: `Your job at ${updated[0].location} is now ${status}`
        });
      }

      res.json(updated[0]);
    } catch (error: any) {
      res.status(500).json({ error: 'Failed to update job' });
    }
  });

  // Complete job with photo proof
  app.post('/api/jobs/:id/complete', requireAuth, upload.single('photo'), async (req: AuthRequest, res) => {
    try {
      const jobId = parseInt(req.params.id);
      if (!req.file) return res.status(400).json({ error: 'Proof photo is required' });

      const photoPath = `/uploads/${req.file.filename}`;
      const updated = await db.update(cleaningJobs)
        .set({ 
          status: 'completed',
          proofPhotoPath: photoPath,
          completedAt: new Date()
        })
        .where(eq(cleaningJobs.id, jobId))
        .returning();

      if (updated.length > 0) {
        // Notify donor
        await db.insert(notifications).values({
          userId: updated[0].donorId,
          message: `Your job at ${updated[0].location} has been completed!`
        });
      }

      res.json(updated[0]);
    } catch (error: any) {
      res.status(500).json({ error: 'Failed to complete job' });
    }
  });

  // Get notifications
  app.get('/api/notifications', requireAuth, async (req: AuthRequest, res) => {
    try {
      const uid = req.user!.uid;
      const user = await getUser(uid);
      if (!user) return res.status(404).json({ error: 'User not found' });

      const notifs = await db.select().from(notifications).where(eq(notifications.userId, user.id)).orderBy(desc(notifications.createdAt));
      res.json(notifs);
    } catch (error: any) {
      res.status(500).json({ error: 'Failed to fetch notifications' });
    }
  });

  // Mark notifications read
  app.post('/api/notifications/read', requireAuth, async (req: AuthRequest, res) => {
    try {
      const uid = req.user!.uid;
      const user = await getUser(uid);
      if (!user) return res.status(404).json({ error: 'User not found' });

      await db.update(notifications).set({ isRead: true }).where(eq(notifications.userId, user.id));
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: 'Failed to mark notifications' });
    }
  });

  // Admin: Toggle verification
  app.patch('/api/admin/cleaners/:id/verify', requireAuth, async (req: AuthRequest, res) => {
    try {
      const cleanerId = parseInt(req.params.id);
      const { isVerified } = req.body;
      
      const updated = await db.update(users)
        .set({ isVerified })
        .where(eq(users.id, cleanerId))
        .returning();

      res.json(updated[0]);
    } catch (error: any) {
      res.status(500).json({ error: 'Failed to verify cleaner' });
    }
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer().catch(console.error);
