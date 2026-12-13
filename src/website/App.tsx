import React, { useCallback, useEffect, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  DEFAULT_SITE_CONTENT,
  DEFAULT_UPDATES,
  EMPTY_BUILDS_STATE,
  INITIAL_RELEASES,
} from './defaultContent';
import type {
  AdminAuthState,
  BuildArtifact,
  BuildsState,
  BuildSlot,
  DownloadProgressState,
  GalleryItem,
  ReleaseRecord,
  RoutePath,
  SiteContent,
  UpdatePost,
} from './types';
import { auth, prepareAuth, watchAuth } from './services/firebaseClient';
import {
  checkAdminStatus,
  executeRealDownload,
  fetchBuildsState,
  fetchGallery,
  fetchReleases,
  fetchSiteContent,
  fetchUpdates,
  verifyPlaySessionWithBackend,
} from './services/siteService';
import { Navbar } from './components/Navbar';
import { Footer } from './components/Footer';
import { AuthGateModal } from './components/AuthGateModal';
import { AnnouncementBannerModal } from './components/AnnouncementBannerModal';
import { MediaLightbox } from './components/MediaLightbox';
import { HomePage } from './pages/HomePage';
import { AboutPage } from './pages/AboutPage';
import { FeaturesPage } from './pages/FeaturesPage';
import { MediaPage } from './pages/MediaPage';
import { UpdatesPage } from './pages/UpdatesPage';
import { DownloadPage } from './pages/DownloadPage';
import { AdminPage } from './pages/AdminPage';

const VALID_ROUTES = new Set<RoutePath>([
  '/',
  '/about',
  '/features',
  '/media',
  '/updates',
  '/download',
  '/admin',
]);

const POST_AUTH_INTENT_KEY = 'atomicfrontline.postAuthIntent';

type PostAuthIntent =
  | { type: 'play'; next: string }
  | { type: 'download'; slot: BuildSlot };

function savePostAuthIntent(intent: PostAuthIntent | null) {
  try {
    if (!intent) sessionStorage.removeItem(POST_AUTH_INTENT_KEY);
    else sessionStorage.setItem(POST_AUTH_INTENT_KEY, JSON.stringify(intent));
  } catch {
    // sessionStorage unavailable
  }
}

function readPostAuthIntent(): PostAuthIntent | null {
  try {
    const raw = sessionStorage.getItem(POST_AUTH_INTENT_KEY);
    return raw ? (JSON.parse(raw) as PostAuthIntent) : null;
  } catch {
    return null;
  }
}

function readCurrentRoute(): RoutePath {
  const path = window.location.pathname as RoutePath;
  return VALID_ROUTES.has(path) ? path : '/';
}

export const App: React.FC = () => {
  const [route, setRoute] = useState<RoutePath>(readCurrentRoute);
  const [user, setUser] = useState<User | null>(auth?.currentUser ?? null);
  const [authHydrated, setAuthHydrated] = useState(false);
  const [adminAuth, setAdminAuth] = useState<AdminAuthState>({
    checked: false,
    isAdmin: false,
    via: 'none',
    localSessionToken: null,
  });

  const [content, setContent] = useState<SiteContent>(DEFAULT_SITE_CONTENT);
  const [builds, setBuilds] = useState<BuildsState>(EMPTY_BUILDS_STATE);
  const [releases, setReleases] = useState<ReleaseRecord[]>(INITIAL_RELEASES);
  const [gallery, setGallery] = useState<GalleryItem[]>([]);
  const [updates, setUpdates] = useState<UpdatePost[]>(DEFAULT_UPDATES);

  const [authModal, setAuthModal] = useState<{ open: boolean; reason?: string }>({ open: false });
  const [announcementOpen, setAnnouncementOpen] = useState(false);

  const [lightbox, setLightbox] = useState<{ items: GalleryItem[]; index: number | null }>({
    items: [],
    index: null,
  });

  const [downloadProgress, setDownloadProgress] = useState<DownloadProgressState>({
    activeSlot: null,
    percent: 0,
    loadedBytes: 0,
    totalBytes: 0,
    statusText: '',
    error: null,
  });

  const refreshAll = useCallback(async () => {
    const [nextContent, nextBuilds, nextReleases, nextGallery, nextUpdates] = await Promise.all([
      fetchSiteContent(),
      fetchBuildsState(),
      fetchReleases(),
      fetchGallery(),
      fetchUpdates(),
    ]);
    setContent(nextContent);
    setBuilds(nextBuilds);
    setReleases(nextReleases);
    setGallery(nextGallery);
    setUpdates(nextUpdates);
  }, []);

  useEffect(() => {
    refreshAll();
  }, [refreshAll]);

  const startBuildDownload = useCallback((build: BuildArtifact, activeUser: User) => {
    executeRealDownload(build, activeUser, setDownloadProgress).catch((err) => {
      setDownloadProgress({
        activeSlot: null,
        percent: 0,
        loadedBytes: 0,
        totalBytes: 0,
        statusText: '',
        error: err instanceof Error ? err.message : 'Download failed.',
      });
    });
  }, []);

  const enterBrowserGame = useCallback(async (activeUser: User, nextTarget = '/play.html') => {
    try {
      const session = await verifyPlaySessionWithBackend(activeUser);
      if (!session.authorized) {
        setAuthModal({
          open: true,
          reason: 'Your session expired. Sign in again to play Atomic Frontline in your browser.',
        });
        return;
      }
      const safeNext = nextTarget.startsWith('/play') ? nextTarget : '/play.html';
      window.location.assign(safeNext);
    } catch (err) {
      setAuthModal({
        open: true,
        reason: err instanceof Error ? err.message : 'Authentication required before entering browser gameplay.',
      });
    }
  }, []);

  useEffect(() => {
    let mounted = true;
    prepareAuth().finally(() => {
      if (!mounted) return;
    });

    const unsub = watchAuth(async (nextUser: User | null) => {
      if (!mounted) return;
      setUser(nextUser);
      setAuthHydrated(true);
      const status = await checkAdminStatus(nextUser);
      if (mounted) setAdminAuth(status);
    });

    return () => {
      mounted = false;
      unsub();
    };
  }, []);

  // Handle direct redirect back from /play.html?auth=required&next=/play.html
  useEffect(() => {
    if (!authHydrated) return;
    const params = new URLSearchParams(window.location.search);
    if (params.get('auth') === 'required') {
      const nextParam = params.get('next') || '/play.html';
      if (user) {
        window.history.replaceState({}, '', window.location.pathname);
        void enterBrowserGame(user, nextParam);
      } else {
        savePostAuthIntent({ type: 'play', next: nextParam });
        setAuthModal({
          open: true,
          reason: 'Authentication is required to access Atomic Frontline browser gameplay. Sign in to continue.',
        });
        window.history.replaceState({}, '', window.location.pathname);
      }
    }
  }, [authHydrated, user, enterBrowserGame]);

  // Resume pending redirect-based auth intent once builds + auth hydrate
  useEffect(() => {
    if (!authHydrated || !user) return;
    const intent = readPostAuthIntent();
    if (!intent) return;

    if (intent.type === 'play') {
      savePostAuthIntent(null);
      void enterBrowserGame(user, intent.next);
      return;
    }

    if (intent.type === 'download') {
      const map: Record<BuildSlot, BuildArtifact> = {
        android: builds.android,
        'pc-installer': builds.pcInstaller,
        'pc-portable': builds.pcPortable,
      };
      const targetBuild = map[intent.slot];
      if (targetBuild.available) {
        savePostAuthIntent(null);
        startBuildDownload(targetBuild, user);
      }
    }
  }, [authHydrated, user, builds, enterBrowserGame, startBuildDownload]);

  useEffect(() => {
    const onPopState = () => {
      setRoute(readCurrentRoute());
      window.scrollTo({ top: 0 });
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const navigate = useCallback((path: RoutePath) => {
    if (window.location.pathname !== path) {
      window.history.pushState({}, '', path);
    }
    setRoute(path);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }, []);

  const launchBrowserGame = useCallback((nextTarget?: unknown) => {
    const target = typeof nextTarget === 'string' && nextTarget.startsWith('/play') ? nextTarget : '/play.html';
    const activeUser = user || auth?.currentUser || null;
    if (!activeUser) {
      savePostAuthIntent({ type: 'play', next: target });
      setAuthModal({
        open: true,
        reason: 'Authentication is required to play Atomic Frontline in your browser.',
      });
      return;
    }
    void enterBrowserGame(activeUser, target);
  }, [user, enterBrowserGame]);

  const handleRequestDownload = useCallback(
    (build: BuildArtifact) => {
      if (!build.available || !build.downloadUrl) return;
      const activeUser = user || auth?.currentUser || null;
      if (!activeUser) {
        savePostAuthIntent({ type: 'download', slot: build.slot });
        setAuthModal({
          open: true,
          reason: `Sign in with Google to download ${build.fileName}.`,
        });
        return;
      }
      startBuildDownload(build, activeUser);
    },
    [user, startBuildDownload],
  );

  const handlePostSignIn = useCallback(
    (signedUser?: User) => {
      const activeUser = signedUser || auth?.currentUser || user;
      setAuthModal({ open: false });
      if (!activeUser) return;
      const intent = readPostAuthIntent();
      if (!intent) return;
      if (intent.type === 'play') {
        savePostAuthIntent(null);
        void enterBrowserGame(activeUser, intent.next);
      } else if (intent.type === 'download') {
        const map: Record<BuildSlot, BuildArtifact> = {
          android: builds.android,
          'pc-installer': builds.pcInstaller,
          'pc-portable': builds.pcPortable,
        };
        const target = map[intent.slot];
        if (target?.available) {
          savePostAuthIntent(null);
          startBuildDownload(target, activeUser);
        }
      }
    },
    [user, builds, enterBrowserGame, startBuildDownload],
  );

  return (
    <div className="min-h-screen flex flex-col bg-[#101114] text-[#F3F3F3]">
      <Navbar
        currentRoute={route}
        onNavigate={navigate}
        onPlayBrowser={launchBrowserGame}
        onOpenAuth={() => {
          savePostAuthIntent(null);
          setAuthModal({ open: true });
        }}
        user={user}
        adminAuth={adminAuth}
        logoUrl={content.logoUrl}
      />

      <main className="flex-1">
        {route === '/' && (
          <HomePage
            content={content}
            builds={builds}
            updates={updates}
            gallery={gallery}
            onNavigate={navigate}
            onPlayBrowser={launchBrowserGame}
            onOpenLightbox={(items, index) => setLightbox({ items, index })}
          />
        )}
        {route === '/about' && (
          <AboutPage content={content} onNavigate={navigate} onPlayBrowser={launchBrowserGame} />
        )}
        {route === '/features' && <FeaturesPage content={content} />}
        {route === '/media' && (
          <MediaPage
            gallery={gallery}
            adminAuth={adminAuth}
            onNavigate={navigate}
            onOpenLightbox={(items, index) => setLightbox({ items, index })}
          />
        )}
        {route === '/updates' && <UpdatesPage updates={updates} />}
        {route === '/download' && (
          <DownloadPage
            builds={builds}
            releases={releases}
            user={user}
            downloadProgress={downloadProgress}
            onRequestDownload={handleRequestDownload}
            onPlayBrowser={launchBrowserGame}
            onOpenAuth={(reason) => {
              savePostAuthIntent(null);
              setAuthModal({ open: true, reason });
            }}
          />
        )}
        {route === '/admin' && (
          <AdminPage
            user={user}
            adminAuth={adminAuth}
            builds={builds}
            gallery={gallery}
            updates={updates}
            content={content}
            onAdminAuthChange={setAdminAuth}
            onRefreshAll={refreshAll}
          />
        )}
      </main>

      <Footer content={content} onNavigate={navigate} onPlayBrowser={launchBrowserGame} />

      <AuthGateModal
        open={authModal.open}
        reason={authModal.reason}
        user={user}
        adminAuth={adminAuth}
        onClose={() => {
          setAuthModal({ open: false });
          savePostAuthIntent(null);
        }}
        onAdminUnlocked={setAdminAuth}
        onOpenAdminPage={() => navigate('/admin')}
        onPostSignInAction={handlePostSignIn}
      />

      <MediaLightbox
        items={lightbox.items}
        activeIndex={lightbox.index}
        onClose={() => setLightbox({ items: [], index: null })}
        onChangeIndex={(index) => setLightbox((prev) => ({ ...prev, index }))}
      />

      <AnnouncementBannerModal
        open={announcementOpen}
        onClose={() => setAnnouncementOpen(false)}
        onViewUpdates={() => navigate('/updates')}
      />

      {!announcementOpen && (
        <button
          type="button"
          onClick={() => setAnnouncementOpen(true)}
          className="fixed bottom-4 right-4 z-40 flex items-center gap-2.5 px-3.5 py-2 bg-[#14161A]/95 border border-[#D6A34A]/50 text-[#F3F3F3] hover:border-[#D6A34A] hover:text-[#D6A34A] shadow-lg backdrop-blur-sm transition-colors"
          aria-label="Open development status notice"
        >
          <span className="h-2 w-2 rounded-full bg-[#D6A34A]" aria-hidden="true" />
          <span className="font-tactical text-xs font-bold tracking-[0.14em] uppercase">
            DEV NOTICE · MARCH 10 UPDATE
          </span>
        </button>
      )}
    </div>
  );
};
