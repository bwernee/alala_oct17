// src/app/services/firebase.service.ts
import { Injectable, inject } from '@angular/core';
import { Auth, signInWithEmailAndPassword, createUserWithEmailAndPassword, signOut, User } from '@angular/fire/auth';
import { Firestore, doc, setDoc, getDoc, addDoc, collection, query, where, orderBy, limit, getDocs, updateDoc, deleteDoc, writeBatch } from '@angular/fire/firestore';
import { onSnapshot, Unsubscribe } from '@firebase/firestore';
import { Storage, ref, uploadBytesResumable, uploadBytes, getDownloadURL, deleteObject } from '@angular/fire/storage';

// Database structure interfaces
interface UserData {
  email: string;
  createdAt: string;
  name?: string;
  phoneNumber?: string;
  photo?: string;
  lastLoginAt?: string;
  role?: 'patient' | 'caregiver' | 'standard';
  securityCode?: string;
  patientInfo?: {
    name: string;
    age?: number;
    gender?: string;
    condition?: string;
    dateOfBirth?: string;
    medicalId?: string;
    notes?: string;
  };
  caregiverInfo?: {
    name: string;
    relationship?: string;
    contactEmail?: string;
    contactPhone?: string;
    notes?: string;
  };
}

interface CategoryMatchSession {
  id: string;
  timestamp: string;
  correct: number;
  total: number;
  accuracy: number;
}

interface UserProgress {
  overallStats: {
    accuracy: number;
    avgTimePerCard: number;
    totalCards: number;
    skippedCards: number;
  };
  categoryStats: {
    name: string;
    icon: string;
    accuracy: number;
    cardsPlayed: number;
    avgTime: number;
  }[];
  categoryMatch: {
    sessions: { [sessionId: string]: CategoryMatchSession };
    totalSessions: number;
    overallAccuracy: number;
  };
  lastCalculated: string;
}

interface GameSession {
  category: string;
  correctAnswers: number;
  totalQuestions: number;
  totalTime: number;
  skipped: number;
  timestamp: string;
}

interface UserCategory {
  id: string;
  name: string;
  description?: string;
  emoji?: string;
  createdAt: number;
  userId: string;
}

interface UserCard {
  id: string;
  categoryId: string;
  userId: string;
  type: 'photo' | 'video' | 'manual';
  src: string;
  label?: string;
  audio?: string | null;
  duration?: number;
  createdAt: number;
}

interface TrustedContact {
  id: string;
  patientUserId: string;
  caregiverUserId: string;
  patientName?: string;
  caregiverName?: string;
  patientEmail?: string;
  caregiverEmail?: string;
  createdAt: string;
  createdBy: string;
}

@Injectable({
  providedIn: 'root'
})
export class FirebaseService {
  private auth = inject(Auth);
  private firestore = inject(Firestore);
  private storage = inject(Storage);

  constructor() {
    console.log('Firebase service initialized successfully');
  }

  async login(email: string, password: string): Promise<User> {
    const userCredential = await signInWithEmailAndPassword(this.auth, email, password);
    return userCredential.user;
  }

  async signup(
    email: string,
    password: string,
    name?: string,
    phoneNumber?: string,
    patientInfo?: {
      name: string;
      age?: number;
      gender?: string;
      condition?: string;
      dateOfBirth?: string;
      medicalId?: string;
      notes?: string;
    },
    caregiverInfo?: {
      name: string;
      relationship?: string;
      contactEmail?: string;
      contactPhone?: string;
      notes?: string;
    }
  ): Promise<User> {
    const userCredential = await createUserWithEmailAndPassword(this.auth, email, password);
    const uid = userCredential.user.uid;

    // Generate a unique security code for this account
    const securityCode = await this.generateUniqueSecurityCode();

    // Create user document with profile data (no default data for games/videos/flashcards)
    const userData: UserData = {
      email: email,
      createdAt: new Date().toISOString(),
      ...(name && { name }),
      ...(phoneNumber && { phoneNumber }),
      role: 'standard',
      securityCode,
      // Store provided profiles; avoid undefined writes
      patientInfo: patientInfo ? this.sanitizeForFirestore(patientInfo) as any : undefined,
      caregiverInfo: caregiverInfo ? this.sanitizeForFirestore(caregiverInfo) as any : undefined
    };

    await setDoc(doc(this.firestore, 'users', uid), this.sanitizeForFirestore(userData));

    // Initialize zeroed progress document so Progress Page shows 0s by default
    await this.initializeUserProgress(uid);

    return userCredential.user;
  }

  /**
   * Create a flashcard under users/{uid}/userFlashcards/{category}/cards/{cardId} and auto-create activity entries.
   * Supports built-in categories (people/places/objects) and custom categories via categoryId.
   * Only allowed for caregivers/standard (not patient mode).
   */
  async createFlashcard(
    card: Omit<UserCard, 'id' | 'userId' | 'createdAt'> &
      { type: 'photo' | 'video' | 'manual'; category?: 'people' | 'places' | 'objects' | 'custom-category' | 'photo-memories'; categoryId?: string }
  ): Promise<string> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    // role check (patient cannot create)
    const profile = await this.getUserProfile(user.uid);
    if (profile?.role === 'patient') {
      throw new Error('Patients cannot create content');
    }

    const cardId = `card_${Date.now()}_${Math.random().toString(36).slice(2,8)}`;
    const data: any = this.sanitizeForFirestore({
      id: cardId,
      userId: user.uid,
      createdAt: Date.now(),
      ...card
    });

    // Determine structured path under userFlashcards
    const builtinCategory = (card as any).category as string | undefined;
    const customCategoryId = (card as any).categoryId as string | undefined;

    if (builtinCategory && ['people','places','objects','custom-category','photo-memories'].includes(builtinCategory)) {
      await setDoc(doc(this.firestore, 'users', user.uid, 'userFlashcards', builtinCategory, 'cards', cardId), data);
    } else if (customCategoryId) {
      // Store custom-category cards under userFlashcards/custom-category/cards/{id} with categoryId inside the doc
      await setDoc(doc(this.firestore, 'users', user.uid, 'userFlashcards', 'custom-category', 'cards', cardId), this.sanitizeForFirestore({ ...data, categoryId: customCategoryId }));
    } else {
      // Fallback: default to photo-memories bucket if no category provided
      await setDoc(doc(this.firestore, 'users', user.uid, 'userFlashcards', 'photo-memories', 'cards', cardId), data);
    }

    // Auto-create activity entries for games referencing this card
    const activities = [
      { id: `nameThatMemory_${cardId}`, type: 'nameThatMemory', cardId },
      { id: `categoryMatch_${cardId}`, type: 'categoryMatch', cardId }
    ];

    for (const a of activities) {
      const activityDoc = doc(this.firestore, 'users', user.uid, 'activities', a.id);
      await setDoc(activityDoc, this.sanitizeForFirestore({
        id: a.id,
        type: a.type,
        cardId: a.cardId,
        createdAt: Date.now()
      }));
    }

    // Cache locally for offline support
    try {
      const cachedKey = `cachedGameFlashcards_${user.uid}`;
      const cached = JSON.parse(localStorage.getItem(cachedKey) || '[]');
      const newCard = {
        id: cardId,
        label: card.label,
        image: card.src || (card as any).image,
        category: builtinCategory || (customCategoryId ? 'custom-category' : 'photo-memories'),
        createdAt: Date.now()
      };
      cached.unshift(newCard);
      localStorage.setItem(cachedKey, JSON.stringify(cached));
    } catch (e) {
      console.warn('Failed to cache flashcard locally:', e);
    }

    return cardId;
  }

  /**
   * Realtime subscription to all user's flashcards aggregated from structured userFlashcards/<bucket>/cards.
   * Maintains backwards compatibility with views expecting a flat list.
   */
  subscribeToFlashcards(onChange: (cards: any[]) => void): Unsubscribe {
    const uid = this.getCurrentUser()?.uid || localStorage.getItem('userId') || '';
    if (!uid) throw new Error('User not authenticated');
    const categories = ['people','places','objects','custom-category','photo-memories'];
    const unsubs: Unsubscribe[] = [];
    const latest: Record<string, any[]> = {};
    const emit = () => {
      const merged = Object.values(latest).flat();
      // Map to flat structure similar to legacy
      const mapped = merged.map((d: any) => ({
        id: d.id,
        label: d.label,
        src: d.src || d.image,
        image: d.image || d.src,
        audio: d.audio,
        category: (d.category || d._bucket || '').toString(),
        createdAt: d.createdAt || Date.now(),
      }));
      // de-dup by label+image
      const seen = new Set<string>();
      const unique = mapped.filter(c => { const k = `${(c.label||'').toLowerCase()}::${c.src||''}`; if (seen.has(k)) return false; seen.add(k); return true; });
      unique.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      onChange(unique);
    };
    for (const cat of categories) {
      const qy = query(collection(this.firestore, 'users', uid, 'userFlashcards', cat, 'cards'), orderBy('createdAt', 'desc'));
      const u = onSnapshot(qy, (snap) => {
        latest[cat] = snap.docs.map(d => ({ _bucket: cat, ...(d.data() as any) }));
        emit();
      });
      unsubs.push(u);
    }
    return () => { unsubs.forEach(u => { try { u(); } catch {} }); };
  }

  /** Subscribe to structured game flashcards across People/Places/Objects (from userFlashcards only) */
  subscribeToGameFlashcards(onChange: (cards: Array<{ id: string; label: string; image: string; category: string; createdAt?: number }>) => void): Unsubscribe {
    let uid = this.getCurrentUser()?.uid || localStorage.getItem('userId') || '';
    if (!uid) { console.warn('subscribeToGameFlashcards: no UID available yet; will no-op.'); return () => {}; }
    const cats: Array<'people' | 'places' | 'objects'> = ['people','places','objects'];
    const unsubs: Unsubscribe[] = [];
    const latest: Record<string, any[]> = {};
    const emit = () => {
      const merged = Object.values(latest).flat().map((d: any) => ({ id: d.id, label: d.label, image: d.src || d.image, category: (d.category || '').toString(), createdAt: d.createdAt }))
        .filter((c: any) => !!c.label && !!c.image);
      const seen = new Set<string>();
      const unique = merged.filter((c: any) => { const k = `${c.category}::${c.label.toLowerCase()}::${c.image}`; if (seen.has(k)) return false; seen.add(k); return true; });
      unique.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      try { localStorage.setItem('cachedGameFlashcards', JSON.stringify(unique)); } catch {}
      onChange(unique as any);
    };
    for (const cat of cats) {
      const qStructured = query(collection(this.firestore, 'users', uid, 'userFlashcards', cat, 'cards'), orderBy('createdAt', 'desc'));
      const u1 = onSnapshot(qStructured, (snap) => {
        latest[cat] = snap.docs.map(d => d.data());
        emit();
      }, (err) => { console.warn('structured snapshot error', err); });
      unsubs.push(u1);
    }
    return () => { unsubs.forEach(u => { try { u(); } catch {} }); };
  }

  /** One-time fetch of game flashcards from structured paths */
  async getGameFlashcardsOnce(): Promise<Array<{ id: string; label: string; image: string; category: string; createdAt?: number }>> {
    const uid = this.getCurrentUser()?.uid || localStorage.getItem('userId') || '';
    if (!uid) return [];
    const out: any[] = [];
    const cats: Array<'people' | 'places' | 'objects'> = ['people','places','objects'];
    for (const cat of cats) {
      try {
        const structured = await getDocs(query(collection(this.firestore, 'users', uid, 'userFlashcards', cat, 'cards'), orderBy('createdAt', 'desc')));
        structured.docs.forEach(d => out.push({ ...(d.data() as any), category: cat }));
      } catch (e) {
        console.warn('getGameFlashcardsOnce structured read error for', cat, e);
      }
    }
    const mapped = out
      .map((d: any) => ({ id: d.id, label: d.label, image: d.src || d.image, category: (d.category || '').toString(), createdAt: d.createdAt }))
      .filter((c: any) => !!c.label && !!c.image);
    const seen = new Set<string>();
    const unique = mapped.filter((c: any) => { const k = `${c.category}::${c.label.toLowerCase()}::${c.image}`; if (seen.has(k)) return false; seen.add(k); return true; });
    unique.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    if (unique.length === 0) {
      // offline/cached fallback
      try {
        const cached = localStorage.getItem('cachedGameFlashcards');
        if (cached) return JSON.parse(cached);
      } catch {}
    }
    return unique as any;
  }

  getCachedGameFlashcards(): Array<{ id: string; label: string; image: string; category: string; createdAt?: number }> {
    try {
      const raw = localStorage.getItem('cachedGameFlashcards');
      return raw ? JSON.parse(raw) : [];
    } catch { return []; }
  }

  // Deprecated migration helper removed: flat 'flashcards' no longer used

  /**
   * Append a progress entry under users/{uid}/activities/{activityId}/progress
   */
  async addActivityProgress(activityId: string, progress: { correct: number; total: number; durationSec?: number; timestamp?: number }): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const p = this.sanitizeForFirestore({
      correct: Number(progress.correct) || 0,
      total: Number(progress.total) || 0,
      durationSec: progress.durationSec ?? null,
      timestamp: progress.timestamp ?? Date.now(),
      accuracy: (Number(progress.total) > 0) ? Number(progress.correct) / Number(progress.total) : 0
    });

    const id = `p_${Date.now()}_${Math.random().toString(36).slice(2,6)}`;
    await setDoc(doc(this.firestore, 'users', user.uid, 'activities', activityId, 'progress', id), p);
  }

  /** Prevent undefined from being written to Firestore (convert to null or remove) */
  private sanitizeForFirestore<T extends Record<string, any>>(obj: T): T {
    const out: any = {};
    Object.keys(obj || {}).forEach(k => {
      const v = (obj as any)[k];
      if (v === undefined) return; // skip undefined entries
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        out[k] = this.sanitizeForFirestore(v);
      } else {
        out[k] = v === undefined ? null : v;
      }
    });
    return out;
  }

  private async generateUniqueSecurityCode(): Promise<string> {
    // 8-character uppercase alphanumeric code (e.g., 4G8K2MPL)
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const length = 8;
    const generate = () => Array.from({ length }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join('');

    // Ensure uniqueness across all users by querying the users collection
    while (true) {
      const candidate = generate();
      const q = query(collection(this.firestore, 'users'), where('securityCode', '==', candidate));
      const snap = await getDocs(q);
      if (snap.empty) return candidate;
      // else loop and try again
    }
  }

  async logout(): Promise<void> {
    // Clear any local caches that could leak between accounts
    try {
      const lastUid = localStorage.getItem('userId');
      localStorage.removeItem('gameSessions'); // legacy key
      if (lastUid) localStorage.removeItem(`gameSessions:${lastUid}`);
      ['peopleCards','placesCards','objectsCards'].forEach(k => localStorage.removeItem(k));
    } catch {}

    await signOut(this.auth);
  }

  getCurrentUser(): User | null {
    return this.auth.currentUser;
  }

  /** Send password reset email */
  async sendPasswordReset(email: string): Promise<void> {
    const auth = this.auth;
    // dynamic import to avoid tree issues
    const mod = await import('@angular/fire/auth');
    await mod.sendPasswordResetEmail(auth as any, email);
  }

  async getUserData(uid: string) {
    const docRef = doc(this.firestore, 'users', uid);
    const docSnap = await getDoc(docRef);
    return docSnap.exists() ? docSnap.data() : null;
  }

  // ===== PATIENT & CAREGIVER PROFILE MANAGEMENT =====

  /**
   * Update user role and profile information
   */
  async updateUserProfile(profileData: {
    name?: string;
    email?: string;
    phoneNumber?: string;
    role?: 'patient' | 'caregiver' | 'standard';
    patientInfo?: {
      name: string;
      dateOfBirth?: string;
      medicalId?: string;
      notes?: string;
    };
    caregiverInfo?: {
      name: string;
      relationship?: string;
      contactPhone?: string;
      notes?: string;
    };
  }): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const updates: Partial<UserData> = {
      ...profileData,
      lastLoginAt: new Date().toISOString()
    };

    await updateDoc(doc(this.firestore, 'users', user.uid), updates);
  }

  /**
   * Get user profile with role-specific information
   */
  async getUserProfile(uid?: string): Promise<UserData | null> {
    const user = this.getCurrentUser();
    const targetUid = uid || user?.uid;

    if (!targetUid) throw new Error('User not authenticated');

    const docRef = doc(this.firestore, 'users', targetUid);
    const docSnap = await getDoc(docRef);
    return docSnap.exists() ? docSnap.data() as UserData : null;
  }

  /**
   * Set user as patient with patient information
   */
  async setAsPatient(patientInfo: {
    name: string;
    dateOfBirth?: string;
    medicalId?: string;
    notes?: string;
  }): Promise<void> {
    await this.updateUserProfile({
      role: 'patient',
      patientInfo
    });
  }

  /**
   * Set user as caregiver with caregiver information
   */
  async setAsCaregiver(caregiverInfo: {
    name: string;
    relationship?: string;
    contactPhone?: string;
    notes?: string;
  }): Promise<void> {
    await this.updateUserProfile({
      role: 'caregiver',
      caregiverInfo
    });
  }

  /**
   * Set user as standard user (no special role)
   */
  async setAsStandard(): Promise<void> {
    await this.updateUserProfile({
      role: 'standard'
    });
  }

  // Progress tracking methods
  async saveGameSession(sessionData: Omit<GameSession, 'timestamp'>): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const gameSession: GameSession = {
      ...sessionData,
      timestamp: new Date().toISOString()
    };

    // Save to users/{uid}/userProgress/stats/gameSessions/{sessionId}
    await addDoc(
      collection(this.firestore, 'users', user.uid, 'userProgress', 'stats', 'gameSessions'),
      gameSession
    );

    // Also save to localStorage for offline support
    try {
      const localKey = `gameSessions_${user.uid}`;
      const localSessions = JSON.parse(localStorage.getItem(localKey) || '[]');
      localSessions.push(gameSession);
      localStorage.setItem(localKey, JSON.stringify(localSessions));
    } catch (e) {
      console.warn('Failed to cache game session locally:', e);
    }
  }

  async getUserGameSessions(userId?: string): Promise<GameSession[]> {
    const user = this.getCurrentUser();
    const targetUserId = userId || user?.uid;

    if (!targetUserId) throw new Error('User not authenticated');

    const q = query(
      collection(this.firestore, 'users', targetUserId, 'userProgress', 'stats', 'gameSessions'),
      orderBy('timestamp', 'desc'),
      limit(100)
    );

    const querySnapshot = await getDocs(q);
    return querySnapshot.docs.map(doc => doc.data() as GameSession);
  }

  /** Realtime subscription to user's game sessions */
  subscribeToGameSessions(onChange: (sessions: GameSession[]) => void): Unsubscribe {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');
    const colRef = collection(this.firestore, 'users', user.uid, 'userProgress', 'stats', 'gameSessions');
    const qy = query(colRef, orderBy('timestamp', 'desc'), limit(500));
    return onSnapshot(qy, (snap) => {
      const list = snap.docs.map(d => d.data() as GameSession);
      onChange(list);
    });
  }

  /** Update a flashcard under users/{uid}/flashcards/{cardId} */
  async updateFlashcard(cardId: string, updates: Partial<Record<string, any>>): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');
    
    // Try to find the flashcard in structured collections first
    const categories = ['people', 'places', 'objects', 'custom-category', 'photo-memories'];
    let updated = false;

    // Prefer to check existence so we don't silently fail when updateDoc would throw
    for (const category of categories) {
      const docRef = doc(this.firestore, 'users', user.uid, 'userFlashcards', category, 'cards', cardId);
      try {
        const snap = await getDoc(docRef);
        if (snap.exists()) {
          await updateDoc(docRef, this.sanitizeForFirestore(updates));
        } else {
          // If the document doesn't exist, perform an upsert (merge) so UI changes are reflected
          await setDoc(docRef, this.sanitizeForFirestore(updates), { merge: true } as any);
        }
        updated = true;
        break;
      } catch (error) {
        // Log and continue to next category
        console.warn(`updateFlashcard: failed for category ${category}:`, error);
        continue;
      }
    }

    // Fallback to legacy flat structure (same behavior: update if exists, otherwise upsert)
    if (!updated) {
      const docRef = doc(this.firestore, 'users', user.uid, 'flashcards', cardId);
      try {
        const snap = await getDoc(docRef);
        if (snap.exists()) {
          await updateDoc(docRef, this.sanitizeForFirestore(updates));
        } else {
          await setDoc(docRef, this.sanitizeForFirestore(updates), { merge: true } as any);
        }
      } catch (error) {
        console.error('updateFlashcard fallback failed:', error);
        throw error;
      }
    }
  }

  /** Delete a flashcard and cascade-remove related activity/progress docs */
  async deleteFlashcard(cardId: string): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const batch = writeBatch(this.firestore);
    const categories = ['people', 'places', 'objects', 'custom-category', 'photo-memories'];
    let deleted = false;
    let batchHasOps = false;

    // Try to find the document in structured collections and delete the first match
    for (const category of categories) {
      const docRef = doc(this.firestore, 'users', user.uid, 'userFlashcards', category, 'cards', cardId);
      try {
        const snap = await getDoc(docRef);
        if (snap.exists()) {
          batch.delete(docRef);
          deleted = true;
          batchHasOps = true;
          break;
        }
      } catch (error) {
        console.warn(`deleteFlashcard: error checking category ${category}:`, error);
        continue;
      }
    }

    // Fallback to legacy flat structure if not found
    if (!deleted) {
      const legacyRef = doc(this.firestore, 'users', user.uid, 'flashcards', cardId);
      try {
        const legacySnap = await getDoc(legacyRef);
        if (legacySnap.exists()) {
          batch.delete(legacyRef);
          batchHasOps = true;
        }
      } catch (error) {
        console.warn('deleteFlashcard: legacy check failed:', error);
      }
    }

    // Delete any activities referencing this card (and their progress subcollections)
    const actsQ = query(collection(this.firestore, 'users', user.uid, 'activities'), where('cardId', '==', cardId));
    const actsSnap = await getDocs(actsQ);
    for (const a of actsSnap.docs) {
      // Delete progress subcollection entries
      const progSnap = await getDocs(collection(this.firestore, 'users', user.uid, 'activities', a.id, 'progress'));
      progSnap.docs.forEach(p => { batch.delete(p.ref); batchHasOps = true; });
      // Delete the activity doc
      batch.delete(a.ref);
      batchHasOps = true;
    }

    if (batchHasOps) {
      await batch.commit();
    } else {
      // Nothing to delete; still notify so UI can react if needed
      console.info('deleteFlashcard: no matching documents found to delete for', cardId);
    }

    // Notify UI to refresh cross-views (same-device event)
    try { window.dispatchEvent(new CustomEvent('flashcard-deleted', { detail: { cardId } })); } catch {}
  }

  async saveUserProgress(progressData: Partial<UserProgress>): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const updatedProgress = {
      ...progressData,
      lastUpdated: new Date().toISOString()
    };

    await setDoc(
      doc(this.firestore, 'users', user.uid, 'userProgress', 'stats'),
      updatedProgress,
      { merge: true }
    );
  }

  async getUserProgress(userId?: string): Promise<UserProgress | null> {
    const user = this.getCurrentUser();
    const targetUserId = userId || user?.uid;

    if (!targetUserId) throw new Error('User not authenticated');

    const docRef = doc(this.firestore, 'users', targetUserId, 'userProgress', 'stats');
    const docSnap = await getDoc(docRef);
    return docSnap.exists() ? docSnap.data() as UserProgress : null;
  }

  // ===== VIDEOS (Firebase Storage + Firestore metadata) =====
  /** Upload a user video to Firebase Storage and create metadata under users/{uid}/videos */
  async uploadUserVideo(file: Blob, label?: string, progressCb?: (percent: number) => void): Promise<{ id: string; downloadURL: string; createdAt: number; storagePath: string; label?: string; }> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const id = `vid_${Date.now()}_${Math.random().toString(36).slice(2,8)}`;
    const path = `videos/${id}.mp4`;
    const storageRef = ref(this.storage, `users/${user.uid}/${path}`);

    // Use resumable upload to provide progress events and more robust network handling
    return await new Promise(async (resolve, reject) => {
      try {
        const uploadTask: any = uploadBytesResumable(storageRef, file as any);
        uploadTask.on('state_changed', (snapshot: any) => {
          try {
            const percent = snapshot.totalBytes ? Math.round((snapshot.bytesTransferred / snapshot.totalBytes) * 100) : 0;
            if (progressCb) progressCb(percent);
          } catch (e) { /* ignore progress errors */ }
        }, (err: any) => {
          reject(err);
        }, async () => {
          try {
            const url = await getDownloadURL(uploadTask.snapshot.ref);
            const meta = { id, userId: user.uid, storagePath: path, downloadURL: url, label: label || null, createdAt: Date.now() } as any;
            await setDoc(doc(this.firestore, 'users', user.uid, 'videos', id), this.sanitizeForFirestore(meta));
            resolve({ id, downloadURL: url, createdAt: meta.createdAt, storagePath: path, label });
          } catch (e) { reject(e); }
        });
      } catch (err) {
        reject(err);
      }
    });
  }

  /** Generic helper: upload a blob to Storage at a specified key under users/{uid}/{key} and return downloadURL and storagePath */
  async uploadFileToStorage(keyPath: string, file: Blob, progressCb?: (percent: number) => void): Promise<{ downloadURL: string; storagePath: string }> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');
    const storageRef = ref(this.storage, `users/${user.uid}/${keyPath}`);
    return await new Promise((resolve, reject) => {
      try {
        const uploadTask: any = uploadBytesResumable(storageRef, file as any);
        uploadTask.on('state_changed', (snapshot: any) => {
          try {
            const percent = snapshot.totalBytes ? Math.round((snapshot.bytesTransferred / snapshot.totalBytes) * 100) : 0;
            if (progressCb) progressCb(percent);
          } catch (e) {}
        }, (err: any) => reject(err), async () => {
          try {
            const url = await getDownloadURL(uploadTask.snapshot.ref);
            resolve({ downloadURL: url, storagePath: keyPath });
          } catch (e) { reject(e); }
        });
      } catch (err) { reject(err); }
    });
  }

  /** Simple fast upload (non-resumable) to Storage and write metadata under users/{uid}/videos/{id} */
  async uploadUserVideoFast(file: Blob, label?: string): Promise<{ id: string; downloadURL: string; createdAt: number; storagePath: string; label?: string; }> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const id = `vid_${Date.now()}_${Math.random().toString(36).slice(2,8)}`;
    const path = `videos/${id}.mp4`;
    const storageRef = ref(this.storage, `users/${user.uid}/${path}`);
    // Non-resumable upload (uploadBytes) is fast for smaller files and simpler to use
    const snapshot = await uploadBytes(storageRef, file as any);
    const url = await getDownloadURL(snapshot.ref);
    const meta = { id, userId: user.uid, storagePath: path, downloadURL: url, label: label || null, createdAt: Date.now() } as any;
    await setDoc(doc(this.firestore, 'users', user.uid, 'videos', id), this.sanitizeForFirestore(meta));
    return { id, downloadURL: url, createdAt: meta.createdAt, storagePath: path, label };
  }

  /** Delete a storage object at users/{uid}/{storagePath} */
  async deleteStoragePath(storagePath: string): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');
    try { await deleteObject(ref(this.storage, `users/${user.uid}/${storagePath}`)); } catch (e) { /* ignore */ }
  }

  /** Subscribe to user's videos metadata for realtime updates */
  subscribeToVideos(onChange: (videos: Array<{ id: string; downloadURL: string; label?: string; createdAt: number }>) => void): Unsubscribe {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');
    const colRef = collection(this.firestore, 'users', user.uid, 'videos');
    const qy = query(colRef, orderBy('createdAt', 'desc'));
    return onSnapshot(qy, (snap) => {
      const list = snap.docs.map(d => d.data() as any).map(v => ({ id: v.id, downloadURL: v.downloadURL, label: v.label || undefined, createdAt: v.createdAt }));
      onChange(list);
    });
  }

  async deleteUserVideo(videoId: string): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');
    const docRef = doc(this.firestore, 'users', user.uid, 'videos', videoId);
    const metaSnap = await getDoc(docRef);
    const meta: any = metaSnap.exists() ? metaSnap.data() : null;
    if (meta?.storagePath) {
      try { await deleteObject(ref(this.storage, `users/${user.uid}/${meta.storagePath}`)); } catch {}
    }
    await deleteDoc(docRef);
  }

  async updateUserVideo(videoId: string, updates: { label?: string }): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');
    const docRef = doc(this.firestore, 'users', user.uid, 'videos', videoId);
    await updateDoc(docRef, this.sanitizeForFirestore(updates));
  }

  // ===== VIDEO MEMORIES inside userFlashcards =====
  /** Save a video memory under users/{uid}/userFlashcards/videoMemories/cards with duplicate prevention */
  async saveVideoMemory(input: { title: string; description?: string | null; videoURL: string; poster?: string | null; storagePath?: string | null }): Promise<string> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const title = (input.title || '').toString().trim();
    const videoURL = (input.videoURL || '').toString().trim();
    if (!title || !videoURL) throw new Error('Title and video URL are required');

  const colRef = collection(this.firestore, 'users', user.uid, 'userFlashcards', 'videoMemories', 'cards');
    // Duplicate check by title OR videoURL
    const [byTitleSnap, byUrlSnap] = await Promise.all([
      getDocs(query(colRef, where('titleLower', '==', title.toLowerCase()))),
      getDocs(query(colRef, where('videoURL', '==', videoURL)))
    ]);
    if (!byTitleSnap.empty || !byUrlSnap.empty) {
      throw new Error('Duplicate video memory detected (same title or video URL)');
    }

    const id = `vm_${Date.now()}_${Math.random().toString(36).slice(2,8)}`;
    const data = this.sanitizeForFirestore({
      id,
      userId: user.uid,
      title,
      titleLower: title.toLowerCase(),
      description: input.description || null,
      videoURL,
      poster: input.poster || null,
      storagePath: input.storagePath || null,
      createdAt: Date.now(),
      category: 'videoMemories'
    });
    await setDoc(doc(this.firestore, 'users', user.uid, 'userFlashcards', 'videoMemories', 'cards', id), data);
    return id;
  }

  /** Realtime subscribe to video memories */
  subscribeToVideoMemories(onChange: (videos: Array<{ id: string; title: string; videoURL: string; poster?: string; createdAt: number }>) => void): Unsubscribe {
    const uid = this.getCurrentUser()?.uid || localStorage.getItem('userId') || '';
    if (!uid) throw new Error('User not authenticated');
    const qy = query(collection(this.firestore, 'users', uid, 'userFlashcards', 'videoMemories', 'cards'), orderBy('createdAt', 'desc'));
    return onSnapshot(qy, (snap) => {
      const list = snap.docs.map(d => d.data() as any).map(v => ({ id: v.id, title: v.title, videoURL: v.videoURL, poster: v.poster || undefined, createdAt: v.createdAt }));
      onChange(list);
    });
  }

  /** Update a video memory document under users/{uid}/userFlashcards/videoMemories/cards/{id} */
  async updateVideoMemory(videoMemoryId: string, updates: Partial<{ title?: string; description?: string | null; videoURL?: string; poster?: string | null; storagePath?: string | null }>): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const docRef = doc(this.firestore, 'users', user.uid, 'userFlashcards', 'videoMemories', 'cards', videoMemoryId);
    try {
      const snap = await getDoc(docRef);
      const prev: any = snap.exists() ? snap.data() : null;
      if (snap.exists()) {
        // If a new storagePath is provided, attempt to delete previous storagePath
        if (updates.storagePath && prev && prev.storagePath && prev.storagePath !== updates.storagePath) {
          try { await deleteObject(ref(this.storage, `users/${user.uid}/${prev.storagePath}`)); } catch (e) { /* ignore */ }
        }
        await updateDoc(docRef, this.sanitizeForFirestore(updates));
      } else {
        // Upsert merge so UI/editor changes are persisted even if doc wasn't created in this branch
        await setDoc(docRef, this.sanitizeForFirestore({ ...updates, id: videoMemoryId, userId: user.uid, createdAt: Date.now() }), { merge: true } as any);
      }
    } catch (error) {
      console.error('updateVideoMemory failed:', error);
      throw error;
    }
  }

  /** Delete a video memory and associated activity entries (if any) */
  async deleteVideoMemory(videoMemoryId: string): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const batch = writeBatch(this.firestore);
    const docRef = doc(this.firestore, 'users', user.uid, 'userFlashcards', 'videoMemories', 'cards', videoMemoryId);
    let hasOps = false;

    try {
      const snap = await getDoc(docRef);
      const meta: any = snap.exists() ? snap.data() : null;
      if (snap.exists()) {
        // Delete associated storage file if present
        if (meta && meta.storagePath) {
          try { await deleteObject(ref(this.storage, `users/${user.uid}/${meta.storagePath}`)); } catch (e) { /* ignore */ }
        }
        batch.delete(docRef);
        hasOps = true;
      }

      // Delete any activities referencing this video memory
      const actsQ = query(collection(this.firestore, 'users', user.uid, 'activities'), where('cardId', '==', videoMemoryId));
      const actsSnap = await getDocs(actsQ);
      for (const a of actsSnap.docs) {
        const progSnap = await getDocs(collection(this.firestore, 'users', user.uid, 'activities', a.id, 'progress'));
        progSnap.docs.forEach(p => { batch.delete(p.ref); hasOps = true; });
        batch.delete(a.ref);
        hasOps = true;
      }

      if (hasOps) await batch.commit();
      else console.info('deleteVideoMemory: nothing to delete for', videoMemoryId);
    } catch (error) {
      console.error('deleteVideoMemory failed:', error);
      throw error;
    }
  }

  // ===== GLOBAL SYNCHRONIZATION =====
  
  /** Global event dispatcher for cross-page synchronization */
  private dispatchGlobalEvent(eventType: string, data: any) {
    try {
      window.dispatchEvent(new CustomEvent(eventType, { detail: data }));
    } catch (error) {
      console.error('Failed to dispatch global event:', error);
    }
  }

  /** Subscribe to global data changes across all collections */
  subscribeToGlobalDataChanges(onChange: (data: {
    flashcards: any[];
    videos: any[];
    videoMemories: any[];
    gameSessions: any[];
  }) => void): Unsubscribe {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const unsubs: Unsubscribe[] = [];
    const latestData = {
      flashcards: [] as any[],
      videos: [] as any[],
      videoMemories: [] as any[],
      gameSessions: [] as any[]
    };

    const emit = () => {
      onChange({ ...latestData });
    };

    // Subscribe to flashcards
    try {
      const flashcardsUnsub = this.subscribeToFlashcards((cards) => {
        latestData.flashcards = cards;
        emit();
      });
      unsubs.push(flashcardsUnsub);
    } catch (error) {
      console.error('Failed to subscribe to flashcards:', error);
    }

    // Subscribe to videos
    try {
      const videosUnsub = this.subscribeToVideos((videos) => {
        latestData.videos = videos;
        emit();
      });
      unsubs.push(videosUnsub);
    } catch (error) {
      console.error('Failed to subscribe to videos:', error);
    }

    // Subscribe to video memories
    try {
      const videoMemoriesUnsub = this.subscribeToVideoMemories((videoMemories) => {
        latestData.videoMemories = videoMemories;
        emit();
      });
      unsubs.push(videoMemoriesUnsub);
    } catch (error) {
      console.error('Failed to subscribe to video memories:', error);
    }

    // Subscribe to game sessions
    try {
      const gameSessionsUnsub = this.subscribeToGameSessions((sessions) => {
        latestData.gameSessions = sessions;
        emit();
      });
      unsubs.push(gameSessionsUnsub);
    } catch (error) {
      console.error('Failed to subscribe to game sessions:', error);
    }

    return () => {
      unsubs.forEach(unsub => {
        try {
          unsub();
        } catch (error) {
          console.error('Failed to unsubscribe:', error);
        }
      });
    };
  }

  // ===== SECURITY CODE LOOKUP =====
  async findUserBySecurityCode(securityCode: string): Promise<{ uid: string; email?: string; name?: string } | null> {
    const qy = query(collection(this.firestore, 'users'), where('securityCode', '==', securityCode));
    const snap = await getDocs(qy);
    if (snap.empty) return null;
    const d = snap.docs[0];
    const data: any = d.data();
    return { uid: d.id, email: data?.email, name: data?.name };
  }

  /** Ensure a zeroed progress document exists for a user */
  private async initializeUserProgress(uid: string): Promise<void> {
    const statsRef = doc(this.firestore, 'users', uid, 'userProgress', 'stats');
    const existing = await getDoc(statsRef);
    if (existing.exists()) return;

    const zeroProgress: UserProgress = {
      overallStats: {
        accuracy: 0,
        avgTimePerCard: 0,
        totalCards: 0,
        skippedCards: 0
      },
      categoryStats: [
        { name: 'People',  icon: '👤', accuracy: 0, cardsPlayed: 0, avgTime: 0 },
        { name: 'Places',  icon: '📍', accuracy: 0, cardsPlayed: 0, avgTime: 0 },
        { name: 'Objects', icon: '📦', accuracy: 0, cardsPlayed: 0, avgTime: 0 },
        { name: 'Category Match', icon: '🧩', accuracy: 0, cardsPlayed: 0, avgTime: 0 }
      ],
      categoryMatch: {
        sessions: {},
        totalSessions: 0,
        overallAccuracy: 0
      },
      lastCalculated: new Date().toISOString()
    };

    await setDoc(statsRef, this.sanitizeForFirestore(zeroProgress));
  }

  /** Public helper to initialize progress for current user (used after login) */
  async ensureProgressInitialized(): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');
    await this.initializeUserProgress(user.uid);
  }

  /** Offline-first support: Get cached data when Firebase is unavailable */
  getCachedData<T>(key: string, fallback: T): T {
    try {
      const uid = this.getCurrentUser()?.uid || localStorage.getItem('userId') || 'anon';
      const cachedKey = `${key}_${uid}`;
      const cached = localStorage.getItem(cachedKey);
      return cached ? JSON.parse(cached) : fallback;
    } catch (e) {
      console.warn(`Failed to get cached data for ${key}:`, e);
      return fallback;
    }
  }

  /** Offline-first support: Cache data locally */
  cacheData<T>(key: string, data: T): void {
    try {
      const uid = this.getCurrentUser()?.uid || localStorage.getItem('userId') || 'anon';
      const cacheKey = `${key}_${uid}`;
      localStorage.setItem(cacheKey, JSON.stringify(data));
    } catch (e) {
      console.warn(`Failed to cache data for ${key}:`, e);
    }
  }

  // ===== CATEGORY MATCH PROGRESS TRACKING =====

  /**
   * Save a Category Match session with automatic accuracy calculation
   */
  async saveCategoryMatchSession(correct: number, total: number): Promise<string> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    if (total <= 0) throw new Error('Total answers must be greater than 0');
    if (correct < 0 || correct > total) throw new Error('Correct answers must be between 0 and total');

    const accuracy = total > 0 ? correct / total : 0;
    const sessionId = `cm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    
    const session: CategoryMatchSession = {
      id: sessionId,
      timestamp: new Date().toISOString(),
      correct,
      total,
      accuracy
    };

    // Get current progress
    const currentProgress = await this.getUserProgress();
    if (!currentProgress) throw new Error('User progress not found');

    // Update the sessions object
    const updatedSessions = {
      ...currentProgress.categoryMatch.sessions,
      [sessionId]: session
    };

    // Calculate new overall accuracy
    const allSessions = Object.values(updatedSessions);
    const totalCorrect = allSessions.reduce((sum, s) => sum + s.correct, 0);
    const totalAnswers = allSessions.reduce((sum, s) => sum + s.total, 0);
    const overallAccuracy = totalAnswers > 0 ? totalCorrect / totalAnswers : 0;

    // Update progress with new session
    const updatedProgress: Partial<UserProgress> = {
      categoryMatch: {
        sessions: updatedSessions,
        totalSessions: allSessions.length,
        overallAccuracy
      },
      lastCalculated: new Date().toISOString()
    };

    await this.saveUserProgress(updatedProgress);
    return sessionId;
  }

  /**
   * Get all Category Match sessions for a user
   */
  async getCategoryMatchSessions(userId?: string): Promise<CategoryMatchSession[]> {
    const user = this.getCurrentUser();
    const targetUserId = userId || user?.uid;

    if (!targetUserId) throw new Error('User not authenticated');

    const progress = await this.getUserProgress(targetUserId);
    if (!progress || !progress.categoryMatch) return [];

    return Object.values(progress.categoryMatch.sessions).sort((a, b) => 
      new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
    );
  }

  /**
   * Get Category Match progress summary for a user
   */
  async getCategoryMatchProgress(userId?: string): Promise<{
    totalSessions: number;
    overallAccuracy: number;
    recentSessions: CategoryMatchSession[];
  } | null> {
    const user = this.getCurrentUser();
    const targetUserId = userId || user?.uid;

    if (!targetUserId) throw new Error('User not authenticated');

    const progress = await this.getUserProgress(targetUserId);
    if (!progress || !progress.categoryMatch) return null;

    const sessions = Object.values(progress.categoryMatch.sessions).sort((a, b) => 
      new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
    );

    return {
      totalSessions: progress.categoryMatch.totalSessions,
      overallAccuracy: progress.categoryMatch.overallAccuracy,
      recentSessions: sessions.slice(0, 10) // Last 10 sessions
    };
  }

  /**
   * Delete a specific Category Match session
   */
  async deleteCategoryMatchSession(sessionId: string): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const currentProgress = await this.getUserProgress();
    if (!currentProgress || !currentProgress.categoryMatch) throw new Error('User progress not found');

    // Remove the session
    const updatedSessions = { ...currentProgress.categoryMatch.sessions };
    delete updatedSessions[sessionId];

    // Recalculate overall accuracy
    const allSessions = Object.values(updatedSessions);
    const totalCorrect = allSessions.reduce((sum, s) => sum + s.correct, 0);
    const totalAnswers = allSessions.reduce((sum, s) => sum + s.total, 0);
    const overallAccuracy = totalAnswers > 0 ? totalCorrect / totalAnswers : 0;

    // Update progress
    const updatedProgress: Partial<UserProgress> = {
      categoryMatch: {
        sessions: updatedSessions,
        totalSessions: allSessions.length,
        overallAccuracy
      },
      lastCalculated: new Date().toISOString()
    };

    await this.saveUserProgress(updatedProgress);
  }

  // ===== USER GALLERY MANAGEMENT =====

  /**
   * Create a new custom category for the current user
   */
  async createUserCategory(categoryData: Omit<UserCategory, 'id' | 'userId' | 'createdAt'>): Promise<string> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const categoryId = `cat_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const category: UserCategory = {
      id: categoryId,
      userId: user.uid,
      createdAt: Date.now(),
      ...categoryData
    };

    await setDoc(doc(this.firestore, 'userCategories', categoryId), category);
    return categoryId;
  }

  /**
   * Get all categories for the current user
   */
  async getUserCategories(userId?: string): Promise<UserCategory[]> {
    const user = this.getCurrentUser();
    const targetUserId = userId || user?.uid;

    if (!targetUserId) throw new Error('User not authenticated');

    const q = query(
      collection(this.firestore, 'userCategories'),
      where('userId', '==', targetUserId),
      orderBy('createdAt', 'desc')
    );

    const querySnapshot = await getDocs(q);
    return querySnapshot.docs.map(doc => doc.data() as UserCategory);
  }

  /**
   * Update a user category
   */
  async updateUserCategory(categoryId: string, updates: Partial<Omit<UserCategory, 'id' | 'userId' | 'createdAt'>>): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    // Verify ownership
    const categoryDoc = await getDoc(doc(this.firestore, 'userCategories', categoryId));
    const categoryData = categoryDoc.data() as UserCategory;
    if (!categoryDoc.exists() || categoryData?.userId !== user.uid) {
      throw new Error('Category not found or access denied');
    }

    await updateDoc(doc(this.firestore, 'userCategories', categoryId), updates);
  }

  /**
   * Delete a user category and all its cards
   */
  async deleteUserCategory(categoryId: string): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    // Verify ownership
    const categoryDoc = await getDoc(doc(this.firestore, 'userCategories', categoryId));
    const categoryData = categoryDoc.data() as UserCategory;
    if (!categoryDoc.exists() || categoryData?.userId !== user.uid) {
      throw new Error('Category not found or access denied');
    }

    // Delete all cards in this category
    const cardsQuery = query(
      collection(this.firestore, 'userCards'),
      where('categoryId', '==', categoryId),
      where('userId', '==', user.uid)
    );

    const cardsSnapshot = await getDocs(cardsQuery);
    const batch = writeBatch(this.firestore);

    cardsSnapshot.docs.forEach(doc => {
      batch.delete(doc.ref);
    });

    // Delete the category
    batch.delete(doc(this.firestore, 'userCategories', categoryId));

    await batch.commit();
  }

  // ===== USER CARD MANAGEMENT =====

  /**
   * Add a new card to a user's category
   */
  async createUserCard(cardData: Omit<UserCard, 'id' | 'userId' | 'createdAt'>): Promise<string> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    // Verify category ownership
    const categoryDoc = await getDoc(doc(this.firestore, 'userCategories', cardData.categoryId));
    const categoryData = categoryDoc.data() as UserCategory;
    if (!categoryDoc.exists() || categoryData?.userId !== user.uid) {
      throw new Error('Category not found or access denied');
    }

    const cardId = `card_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const card: UserCard = {
      id: cardId,
      userId: user.uid,
      createdAt: Date.now(),
      ...cardData
    };

    await setDoc(doc(this.firestore, 'userCards', cardId), card);
    return cardId;
  }

  /**
   * Get all cards for a specific category
   */
  async getUserCards(categoryId: string, userId?: string): Promise<UserCard[]> {
    const user = this.getCurrentUser();
    const targetUserId = userId || user?.uid;

    if (!targetUserId) throw new Error('User not authenticated');

    const q = query(
      collection(this.firestore, 'userCards'),
      where('categoryId', '==', categoryId),
      where('userId', '==', targetUserId),
      orderBy('createdAt', 'desc')
    );

    const querySnapshot = await getDocs(q);
    return querySnapshot.docs.map(doc => doc.data() as UserCard);
  }

  /**
   * Get all cards for a user across all categories
   */
  async getAllUserCards(userId?: string): Promise<UserCard[]> {
    const user = this.getCurrentUser();
    const targetUserId = userId || user?.uid;

    if (!targetUserId) throw new Error('User not authenticated');

    const q = query(
      collection(this.firestore, 'userCards'),
      where('userId', '==', targetUserId),
      orderBy('createdAt', 'desc'),
      limit(500) // Reasonable limit
    );

    const querySnapshot = await getDocs(q);
    return querySnapshot.docs.map(doc => doc.data() as UserCard);
  }

  /**
   * Update a user card
   */
  async updateUserCard(cardId: string, updates: Partial<Omit<UserCard, 'id' | 'userId' | 'createdAt'>>): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    // Verify ownership
    const cardDoc = await getDoc(doc(this.firestore, 'userCards', cardId));
    const cardData = cardDoc.data() as UserCard;
    if (!cardDoc.exists() || cardData?.userId !== user.uid) {
      throw new Error('Card not found or access denied');
    }

    await updateDoc(doc(this.firestore, 'userCards', cardId), updates);
  }

  /**
   * Delete a user card
   */
  async deleteUserCard(cardId: string): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    // Verify ownership
    const cardDoc = await getDoc(doc(this.firestore, 'userCards', cardId));
    const cardData = cardDoc.data() as UserCard;
    if (!cardDoc.exists() || cardData?.userId !== user.uid) {
      throw new Error('Card not found or access denied');
    }

    await deleteDoc(doc(this.firestore, 'userCards', cardId));
  }

  // ===== FILE UPLOAD MANAGEMENT =====

  /**
   * Upload a file (image/audio) to Firebase Storage
   */
  async uploadFile(file: Blob, path: string): Promise<string> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const storageRef = ref(this.storage, `users/${user.uid}/${path}`);
    const snapshot = await uploadBytes(storageRef, file);
    return await getDownloadURL(snapshot.ref);
  }

  /**
   * Delete a file from Firebase Storage
   */
  async deleteFile(path: string): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const storageRef = ref(this.storage, `users/${user.uid}/${path}`);
    await deleteObject(storageRef);
  }

  // ===== DATA MIGRATION HELPERS =====

  /**
   * Migrate local storage data to Firebase for the current user
   */
  async migrateLocalDataToFirebase(): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    console.log('🔄 Starting data migration to Firebase...');

    // Migrate custom categories
    const localCategories = localStorage.getItem('alala_custom_categories_v1');
    if (localCategories) {
      const categories = JSON.parse(localCategories);
      for (const category of categories) {
        try {
          await this.createUserCategory({
            name: category.name,
            description: category.description,
            emoji: category.emoji
          });
          console.log(`✅ Migrated category: ${category.name}`);
        } catch (error) {
          console.error(`❌ Failed to migrate category ${category.name}:`, error);
        }
      }
    }

    // Migrate game sessions
    const localSessions = localStorage.getItem('gameSessions');
    if (localSessions) {
      const sessions = JSON.parse(localSessions);
      for (const session of sessions) {
        try {
          await this.saveGameSession(session);
          console.log(`✅ Migrated game session from ${session.timestamp}`);
        } catch (error) {
          console.error(`❌ Failed to migrate game session:`, error);
        }
      }
    }

    console.log('✅ Data migration completed');
  }

  /**
   * Clear all user data (for account deletion)
   */
  async clearAllUserData(): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const batch = writeBatch(this.firestore);

    // Delete all user categories
    const categoriesQuery = query(
      collection(this.firestore, 'userCategories'),
      where('userId', '==', user.uid)
    );
    const categoriesSnapshot = await getDocs(categoriesQuery);
    categoriesSnapshot.docs.forEach(doc => batch.delete(doc.ref));

    // Delete all user cards
    const cardsQuery = query(
      collection(this.firestore, 'userCards'),
      where('userId', '==', user.uid)
    );
    const cardsSnapshot = await getDocs(cardsQuery);
    cardsSnapshot.docs.forEach(doc => batch.delete(doc.ref));

    // Delete all game sessions
    const sessionsQuery = query(
      collection(this.firestore, 'gameSessions'),
      where('userId', '==', user.uid)
    );
    const sessionsSnapshot = await getDocs(sessionsQuery);
    sessionsSnapshot.docs.forEach(doc => batch.delete(doc.ref));

    // Delete user progress (includes Category Match sessions)
    batch.delete(doc(this.firestore, 'users', user.uid, 'userProgress', 'stats'));

    // Delete user profile
    batch.delete(doc(this.firestore, 'users', user.uid));

    await batch.commit();
  }

  // ===== TRUSTED CONTACTS MANAGEMENT =====

  /**
   * Add a trusted contact relationship
   */
  async addTrustedContact(patientUserId: string, caregiverUserId: string, contactInfo: any): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    // Only the patient or caregiver can create this relationship
    if (user.uid !== patientUserId && user.uid !== caregiverUserId) {
      throw new Error('Access denied');
    }

    const contactId = `${caregiverUserId}_${patientUserId}`;
    const trustedContact = {
      id: contactId,
      patientUserId,
      caregiverUserId,
      ...contactInfo,
      createdAt: new Date().toISOString(),
      createdBy: user.uid
    };

    await setDoc(doc(this.firestore, 'trustedContacts', contactId), trustedContact);
  }

  /**
   * Get trusted contacts for a user (both as patient and caregiver)
   */
  async getTrustedContacts(): Promise<any[]> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    // Get contacts where user is the patient
    const asPatientQuery = query(
      collection(this.firestore, 'trustedContacts'),
      where('patientUserId', '==', user.uid)
    );

    // Get contacts where user is the caregiver
    const asCaregiverQuery = query(
      collection(this.firestore, 'trustedContacts'),
      where('caregiverUserId', '==', user.uid)
    );

    const [patientSnapshot, caregiverSnapshot] = await Promise.all([
      getDocs(asPatientQuery),
      getDocs(asCaregiverQuery)
    ]);

    const contacts = [
      ...patientSnapshot.docs.map(doc => ({ ...doc.data(), role: 'patient' })),
      ...caregiverSnapshot.docs.map(doc => ({ ...doc.data(), role: 'caregiver' }))
    ];

    return contacts;
  }

  /**
   * Remove a trusted contact relationship
   */
  async removeTrustedContact(contactId: string): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    // Verify the user is part of this relationship
    const contactDoc = await getDoc(doc(this.firestore, 'trustedContacts', contactId));
    if (!contactDoc.exists()) {
      throw new Error('Contact relationship not found');
    }

    const contactData = contactDoc.data() as TrustedContact;
    if (contactData?.patientUserId !== user.uid && contactData?.caregiverUserId !== user.uid) {
      throw new Error('Access denied');
    }

    await deleteDoc(doc(this.firestore, 'trustedContacts', contactId));
  }

  /**
   * Verify if a user can access another user's data (trusted contact check)
   */
  async canAccessUserData(targetUserId: string): Promise<boolean> {
    const user = this.getCurrentUser();
    if (!user) return false;

    // Users can always access their own data
    if (user.uid === targetUserId) return true;

    // Check if there's a trusted contact relationship
    const contactId = `${user.uid}_${targetUserId}`;
    const contactDoc = await getDoc(doc(this.firestore, 'trustedContacts', contactId));

    return contactDoc.exists();
  }
}
