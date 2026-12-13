import React, { useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  Clock,
  Cpu,
  Download,
  Maximize2,
  Play,
  Shield,
  Users,
} from 'lucide-react';
import { PROMO_SHOWCASE_MEDIA } from '../defaultContent';
import type { BuildsState, GalleryItem, RoutePath, SiteContent, UpdatePost } from '../types';
import { AshfallMapExplorer } from '../components/AshfallMapExplorer';
import { ArsenalShowcase } from '../components/ArsenalShowcase';
import { HelmetNarrativeStage } from '../motion/HelmetNarrativeStage';
import { KineticText } from '../motion/KineticText';
import { Reveal } from '../motion/Reveal';
import { ScrollTelemetryBar } from '../motion/ScrollTelemetryBar';

interface HomePageProps {
  content: SiteContent;
  builds: BuildsState;
  updates: UpdatePost[];
  gallery: GalleryItem[];
  onNavigate: (path: RoutePath) => void;
  onPlayBrowser: (target?: string) => void;
  onOpenLightbox: (items: GalleryItem[], index: number) => void;
}

const DOSSIER_TABS = [
  {
    id: 'ballistics',
    label: '01 / BALLISTICS & RECOIL',
    title: '60 HZ SIMULATION & DETERMINISTIC SPRAY',
    body: 'Every firearm models muzzle velocity, damage drop-off ranges, head and limb multipliers, surface penetration ratings, and learnable spray patterns with tactical vs. empty reloads.',
    image: '/assets/loading-firefight-poster.jpg',
    specs: [
      ['Simulation Rate', '60 Hz Ballistics'],
      ['Reload Mechanics', 'Tactical & Dry Reloads'],
      ['Ordnance', 'Cookable Frag & Melee'],
      ['Movement', 'Sprint · Slide · Vault'],
    ],
  },
  {
    id: 'multiplayer',
    label: '02 / SQUAD RELAY & VOICE',
    title: 'FIREBASE PROFILES & WEBRTC VOICE',
    body: 'Authenticate with Google via Firebase, manage friend lists by Player ID, form 2- or 4-player squads, host password-protected custom lobbies, and talk over optional peer-to-peer WebRTC voice.',
    image: '/assets/loading-squad.jpg',
    specs: [
      ['Identity', 'Firebase Auth & Player ID'],
      ['Match Relay', 'WebSocket Room Server'],
      ['Private Lobbies', 'Password & Rule Controls'],
      ['Voice Comms', 'Optional WebRTC Voice'],
    ],
  },
  {
    id: 'render',
    label: '03 / ADAPTIVE RENDERING',
    title: 'N8AO, SMAA, CAS & MOBILE TOUCH HUD',
    body: 'Hardware-tuned WebGL2 pipeline featuring N8AO ambient occlusion, SMAA anti-aliasing, contrast-adaptive sharpening, dynamic resolution scaling, and a full custom touch HUD editor on Android.',
    image: '/brand/key-visual.webp',
    specs: [
      ['Post-Processing', 'N8AO + SMAA + CAS'],
      ['Occlusion', 'PVS Sector Culling'],
      ['Mobile Controls', 'Dual-Stick + HUD Editor'],
      ['Packages', 'Windows .exe · Android .apk'],
    ],
  },
];

const VERIFIED_ROADMAP = [
  {
    status: 'COMPLETED',
    tag: 'LIVE // v1.0.0',
    title: 'Multi-Platform Core Launch',
    detail:
      'Windows x64 NSIS Installer & Portable (.exe), Android release (.apk), and WebGL2 browser client with Ashfall Island (14 sectors), Dockyard Harbor, 12 firearms, 6-slot Gunsmith, 4x4 MRAP, Recon Buggy, and Firebase Auth.',
  },
  {
    status: 'ACTIVE',
    tag: 'MARCH 10 DEPLOYMENT',
    title: 'Next Major Content & Engine Update',
    detail:
      'Development resumes after March 9 with a major update scheduled for March 10 focusing on combat polish, mobile HUD responsiveness, and platform stability.',
  },
  {
    status: 'PLANNED',
    tag: 'COMING SOON',
    title: 'Ranked Competitive Seasons',
    detail:
      'Dedicated skill-tier brackets, regional matchmaking queues, and seasonal leaderboards.',
  },
];

export const HomePage: React.FC<HomePageProps> = ({
  content,
  builds,
  updates,
  gallery,
  onNavigate,
  onPlayBrowser,
  onOpenLightbox,
}) => {
  const [activeTab, setActiveTab] = useState(0);
  const currentDossier = DOSSIER_TABS[activeTab];
  const latestUpdate = updates[0];
  const mediaPreview = gallery.length > 0 ? gallery.slice(0, 3) : PROMO_SHOWCASE_MEDIA;

  const scrollToOverview = () => {
    const el = document.getElementById('game-overview');
    if (el) el.scrollIntoView({ behavior: 'smooth' });
  };

  return (
    <div className="bg-[#0C0D10] text-[#F3F3F3]">
      <ScrollTelemetryBar />

      {/* 1. CINEMATIC HERO */}
      <HelmetNarrativeStage
        content={content}
        builds={builds}
        latestUpdate={latestUpdate}
        onNavigate={onNavigate}
        onPlayBrowser={onPlayBrowser}
        onExploreClick={scrollToOverview}
      />

      {/* 2. GAME OVERVIEW & PLATFORM ARCHITECTURE */}
      <section id="game-overview" className="relative py-24 sm:py-32 bg-[#0C0D10] border-b border-[#F3F3F3]/10">
        <div className="max-w-7xl mx-auto px-5 sm:px-8 grid lg:grid-cols-12 gap-12 items-start">
          <Reveal variant="mask" className="lg:col-span-7 space-y-6">
            <div className="flex items-center gap-3">
              <span className="h-[2px] w-10 bg-[#D6A34A]" />
              <span className="font-tactical text-xs font-bold tracking-[0.24em] uppercase text-[#D6A34A]">
                {content.introLabel}
              </span>
            </div>
            <KineticText
              text={content.introTitle}
              as="h2"
              className="font-display text-5xl sm:text-6xl font-extrabold uppercase leading-[0.88] text-[#F3F3F3]"
            />
            <p className="text-base sm:text-lg text-[#D0D3D8] leading-relaxed">
              {content.introBody}
            </p>
            <div className="flex flex-wrap gap-3 pt-2">
              <button
                type="button"
                onClick={() => onNavigate('/about')}
                className="af-btn-secondary h-11 px-6 inline-flex items-center gap-2 text-sm"
              >
                ABOUT THE STUDIO &amp; VISION
                <ArrowRight className="w-4 h-4 text-[#D6A34A]" />
              </button>
              <button
                type="button"
                onClick={() => onNavigate('/features')}
                className="af-btn-secondary h-11 px-6 inline-flex items-center gap-2 text-sm"
              >
                ALL GAMEPLAY SYSTEMS
              </button>
            </div>
          </Reveal>

          <Reveal variant="scale" delayMs={120} className="lg:col-span-5 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-1 gap-4">
            <div className="bg-[#14161B] border border-[#F3F3F3]/10 p-6 space-y-2">
              <div className="font-tactical text-xs font-bold uppercase tracking-[0.2em] text-[#D6A34A]">
                CROSS-PLATFORM DEPLOYMENT
              </div>
              <div className="font-display text-2xl font-bold uppercase text-[#F3F3F3]">
                WINDOWS · ANDROID · WEBGL2
              </div>
              <p className="text-sm text-[#A0A3A8] leading-relaxed">
                Native Windows x64 (.exe Installer &amp; Portable), Android (.apk) with dual-stick touch HUD editor, and instant browser play.
              </p>
            </div>
            <div className="bg-[#14161B] border border-[#F3F3F3]/10 p-6 space-y-2">
              <div className="font-tactical text-xs font-bold uppercase tracking-[0.2em] text-[#D6A34A]">
                TACTICAL AI &amp; NAVIGATION
              </div>
              <div className="font-display text-2xl font-bold uppercase text-[#F3F3F3]">
                RECAST / DETOUR NAVMESH BOTS
              </div>
              <p className="text-sm text-[#A0A3A8] leading-relaxed">
                Populate Solo, Duo, Squad, or Strike Squad lobbies with navmesh-routed tactical bots featuring sight and sound perception.
              </p>
            </div>
          </Reveal>
        </div>
      </section>

      {/* 3. ASHFALL ISLAND 14-SECTOR INTERACTIVE MAP EXPLORER */}
      <AshfallMapExplorer />

      {/* 4. GAME MODES SHOWCASE (BATTLE ROYALE & 4V4 STRIKE SQUAD) */}
      <section className="py-24 sm:py-32 bg-[#101216] border-t border-[#F3F3F3]/10">
        <div className="max-w-7xl mx-auto px-5 sm:px-8 space-y-12">
          <Reveal variant="mask">
            <div className="space-y-3 max-w-2xl">
              <div className="flex items-center gap-3">
                <span className="h-[2px] w-10 bg-[#D6A34A]" />
                <span className="font-tactical text-xs font-bold tracking-[0.24em] uppercase text-[#D6A34A]">
                  ACTIVE COMBAT MODES
                </span>
              </div>
              <h2 className="font-display text-5xl sm:text-6xl font-extrabold uppercase leading-[0.88] text-[#F3F3F3]">
                BATTLE ROYALE &amp; 4V4 STRIKE SQUAD
              </h2>
            </div>
          </Reveal>

          <div className="grid lg:grid-cols-2 gap-8">
            {/* Battle Royale Card */}
            <Reveal variant="scale">
              <article className="group h-full bg-[#14161B] border border-[#F3F3F3]/12 hover:border-[#D6A34A]/60 transition-colors overflow-hidden flex flex-col">
                <div className="relative aspect-[16/9] overflow-hidden">
                  <img
                    src="/assets/loading-squad.jpg"
                    alt="Battle Royale C-130 Insertion on Ashfall Island"
                    className="w-full h-full object-cover transition-transform duration-700 group-hover:scale-105"
                  />
                  <div className="absolute inset-0 bg-gradient-to-t from-[#14161B] via-[#14161B]/20 to-transparent" />
                  <div className="absolute top-4 left-4 bg-[#0C0D10]/85 border border-[#D6A34A]/45 px-3 py-1 font-tactical text-xs font-bold uppercase tracking-[0.18em] text-[#EBC06D]">
                    SOLO · DUO · 4-PLAYER SQUAD
                  </div>
                </div>
                <div className="p-7 sm:p-8 flex-1 flex flex-col justify-between gap-6">
                  <div className="space-y-3">
                    <h3 className="font-display text-4xl font-extrabold uppercase text-[#F3F3F3]">
                      BATTLE ROYALE // ASHFALL ISLAND
                    </h3>
                    <p className="text-sm sm:text-base text-[#A0A3A8] leading-relaxed">
                      Every operator drops unarmed from C-130 tactical transport into the 2,400m × 2,400m Ashfall Island warzone. Skydive, parachute into 14 named sectors, scavenge firearms, armor plates, medkits, and vehicles while rotating ahead of the shrinking zone circle.
                    </p>
                  </div>
                  <div className="grid grid-cols-2 gap-4 pt-4 border-t border-[#F3F3F3]/10 text-xs font-tactical uppercase tracking-[0.15em]">
                    <div>
                      <span className="text-[#A0A3A8] block">Insertion</span>
                      <span className="text-sm font-bold text-[#F3F3F3]">C-130 Airdrop &amp; Chute</span>
                    </div>
                    <div>
                      <span className="text-[#A0A3A8] block">Ground &amp; Air</span>
                      <span className="text-sm font-bold text-[#F3F3F3]">MRAP · Buggy · AF-29</span>
                    </div>
                  </div>
                </div>
              </article>
            </Reveal>

            {/* 4v4 Strike Squad Card */}
            <Reveal variant="scale" delayMs={120}>
              <article className="group h-full bg-[#14161B] border border-[#F3F3F3]/12 hover:border-[#D6A34A]/60 transition-colors overflow-hidden flex flex-col">
                <div className="relative aspect-[16/9] overflow-hidden">
                  <img
                    src="/assets/loading-firefight-poster.jpg"
                    alt="4v4 Strike Squad Economy Rounds at Dockyard Harbor"
                    className="w-full h-full object-cover transition-transform duration-700 group-hover:scale-105"
                  />
                  <div className="absolute inset-0 bg-gradient-to-t from-[#14161B] via-[#14161B]/20 to-transparent" />
                  <div className="absolute top-4 left-4 bg-[#0C0D10]/85 border border-[#D6A34A]/45 px-3 py-1 font-tactical text-xs font-bold uppercase tracking-[0.18em] text-[#EBC06D]">
                    4V4 TACTICAL ECONOMY
                  </div>
                </div>
                <div className="p-7 sm:p-8 flex-1 flex flex-col justify-between gap-6">
                  <div className="space-y-3">
                    <h3 className="font-display text-4xl font-extrabold uppercase text-[#F3F3F3]">
                      CLASH SQUAD // AI VOICE TEAMMATES
                    </h3>
                    <p className="text-sm sm:text-base text-[#A0A3A8] leading-relaxed">
                      Round-based tactical combat inside Dockyard Harbor alongside four voice-responsive AI teammates (Arin, Kiro, Niko, and Rian) directly in your browser. Spend earned match credits during the pre-round buy phase, coordinate by name or squad callout, and contest tight industrial lanes.
                    </p>
                  </div>
                  <div className="space-y-4">
                    <div className="grid grid-cols-2 gap-4 pt-4 border-t border-[#F3F3F3]/10 text-xs font-tactical uppercase tracking-[0.15em]">
                      <div>
                        <span className="text-[#A0A3A8] block">AI Squad</span>
                        <span className="text-sm font-bold text-[#F3F3F3]">Arin · Kiro · Niko · Rian</span>
                      </div>
                      <div>
                        <span className="text-[#A0A3A8] block">Custom Rulesets</span>
                        <span className="text-sm font-bold text-[#F3F3F3]">FFA · Gun Game · TDM · 1v1</span>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => onPlayBrowser('/play.html?mode=strike-squad')}
                      className="af-btn-primary h-10 px-5 text-xs inline-flex items-center gap-2"
                    >
                      <Play className="w-3.5 h-3.5 fill-current" />
                      PLAY CLASH SQUAD IN BROWSER
                    </button>
                  </div>
                </div>
              </article>
            </Reveal>
          </div>
        </div>
      </section>

      {/* 5. INTERACTIVE ARSENAL, 6-SLOT GUNSMITH & VEHICLES */}
      <ArsenalShowcase />

      {/* 6. GAMEPLAY SYSTEMS & RENDERING DOSSIER */}
      <section className="py-24 sm:py-32 bg-[#101216] border-t border-[#F3F3F3]/10">
        <div className="max-w-7xl mx-auto px-5 sm:px-8 space-y-12">
          <Reveal variant="mask">
            <div className="flex flex-col md:flex-row md:items-end justify-between gap-6">
              <div className="space-y-3 max-w-2xl">
                <div className="flex items-center gap-3">
                  <span className="h-[2px] w-10 bg-[#D6A34A]" />
                  <span className="font-tactical text-xs font-bold tracking-[0.24em] uppercase text-[#D6A34A]">
                    ENGINE &amp; COMBAT ARCHITECTURE
                  </span>
                </div>
                <h2 className="font-display text-5xl sm:text-6xl font-extrabold uppercase leading-[0.88] text-[#F3F3F3]">
                  CORE GAMEPLAY SYSTEMS
                </h2>
              </div>
              <button
                type="button"
                onClick={() => onNavigate('/features')}
                className="af-btn-secondary h-11 px-6 inline-flex items-center gap-2 text-sm self-start"
              >
                FULL FEATURE MATRIX
                <ArrowRight className="w-4 h-4 text-[#D6A34A]" />
              </button>
            </div>
          </Reveal>

          <div className="flex flex-wrap gap-2 border-b border-[#F3F3F3]/10 pb-4">
            {DOSSIER_TABS.map((tab, idx) => {
              const active = idx === activeTab;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(idx)}
                  className={`px-4 py-2.5 font-tactical text-xs font-bold uppercase tracking-[0.18em] border transition-colors ${
                    active
                      ? 'bg-[#D6A34A] border-[#D6A34A] text-[#0C0D10]'
                      : 'bg-[#14161B] border-[#F3F3F3]/12 text-[#A0A3A8] hover:text-[#F3F3F3]'
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          <div key={currentDossier.id} className="grid lg:grid-cols-12 gap-10 items-center af-wipe-in">
            <div className="lg:col-span-6 space-y-6">
              <h3 className="font-display text-4xl font-extrabold uppercase leading-[0.92] text-[#F3F3F3]">
                {currentDossier.title}
              </h3>
              <p className="text-base text-[#A0A3A8] leading-relaxed">{currentDossier.body}</p>
              <div className="grid grid-cols-2 gap-4 pt-4 border-t border-[#F3F3F3]/10">
                {currentDossier.specs.map(([label, val]) => (
                  <div key={label} className="bg-[#14161B] border border-[#F3F3F3]/10 p-4">
                    <div className="font-tactical text-[11px] uppercase tracking-[0.18em] text-[#A0A3A8]">
                      {label}
                    </div>
                    <div className="font-display text-xl font-bold uppercase text-[#EBC06D] mt-0.5">
                      {val}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            <div className="lg:col-span-6">
              <div className="relative aspect-video overflow-hidden border border-[#D6A34A]/30 bg-[#14161B]">
                <img
                  src={currentDossier.image}
                  alt={currentDossier.title}
                  className="w-full h-full object-cover af-frame-settle"
                />
                <div className="absolute inset-0 bg-gradient-to-t from-[#0C0D10]/70 via-transparent to-transparent" />
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* 7. MEDIA GALLERY PREVIEW */}
      <section className="py-24 sm:py-32 bg-[#0C0D10] border-t border-[#F3F3F3]/10">
        <div className="max-w-7xl mx-auto px-5 sm:px-8 space-y-12">
          <Reveal variant="mask">
            <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-6">
              <div className="space-y-3">
                <div className="flex items-center gap-3">
                  <span className="h-[2px] w-10 bg-[#D6A34A]" />
                  <span className="font-tactical text-xs font-bold tracking-[0.24em] uppercase text-[#D6A34A]">
                    REELS &amp; KEY VISUALS
                  </span>
                </div>
                <h2 className="font-display text-5xl sm:text-6xl font-extrabold uppercase leading-[0.88] text-[#F3F3F3]">
                  MEDIA GALLERY
                </h2>
              </div>
              <button
                type="button"
                onClick={() => onNavigate('/media')}
                className="af-btn-secondary h-11 px-6 inline-flex items-center gap-2 text-sm self-start"
              >
                OPEN FULL GALLERY
                <ArrowRight className="w-4 h-4 text-[#D6A34A]" />
              </button>
            </div>
          </Reveal>

          <div className="grid md:grid-cols-3 gap-6">
            {mediaPreview.map((item, idx) => (
              <Reveal key={item.id} variant="scale" delayMs={idx * 80}>
                <button
                  type="button"
                  onClick={() => onOpenLightbox(mediaPreview, idx)}
                  className="group w-full text-left bg-[#14161B] border border-[#F3F3F3]/12 hover:border-[#D6A34A]/65 transition-colors overflow-hidden"
                >
                  <div className="relative aspect-video overflow-hidden bg-[#0C0D10]">
                    <img
                      src={item.thumbnailUrl || item.url}
                      alt={item.title}
                      className="w-full h-full object-cover transition-transform duration-700 group-hover:scale-105"
                    />
                    <div className="absolute inset-0 bg-[#0C0D10]/35 group-hover:bg-[#0C0D10]/15 transition-colors flex items-center justify-center">
                      <span className="w-12 h-12 rounded-full bg-[#0C0D10]/80 border border-[#D6A34A]/70 flex items-center justify-center text-[#EBC06D] group-hover:scale-110 transition-transform">
                        {item.type === 'video' ? (
                          <Play className="w-5 h-5 fill-current ml-0.5" />
                        ) : (
                          <Maximize2 className="w-5 h-5" />
                        )}
                      </span>
                    </div>
                  </div>
                  <div className="p-5 space-y-1.5">
                    <div className="font-tactical text-[11px] font-bold uppercase tracking-[0.18em] text-[#D6A34A]">
                      {item.category}
                    </div>
                    <h3 className="font-display text-2xl font-bold uppercase text-[#F3F3F3]">
                      {item.title}
                    </h3>
                    <p className="text-xs text-[#A0A3A8] line-clamp-2">{item.caption}</p>
                  </div>
                </button>
              </Reveal>
            ))}
          </div>
        </div>
      </section>

      {/* 8. LATEST UPDATES & VERIFIED ROADMAP */}
      <section className="py-24 sm:py-32 bg-[#101216] border-t border-[#F3F3F3]/10">
        <div className="max-w-7xl mx-auto px-5 sm:px-8 grid lg:grid-cols-12 gap-12">
          {/* Latest Dispatch */}
          <div className="lg:col-span-6 space-y-6">
            <Reveal variant="mask">
              <div className="space-y-3">
                <div className="flex items-center gap-3">
                  <span className="h-[2px] w-10 bg-[#D6A34A]" />
                  <span className="font-tactical text-xs font-bold tracking-[0.24em] uppercase text-[#D6A34A]">
                    LATEST DISPATCH
                  </span>
                </div>
                <h2 className="font-display text-5xl font-extrabold uppercase leading-[0.88] text-[#F3F3F3]">
                  RELEASE NOTES
                </h2>
              </div>
            </Reveal>

            {latestUpdate && (
              <Reveal variant="scale">
                <article className="bg-[#14161B] border border-[#D6A34A]/35 p-7 space-y-5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="px-2.5 py-1 bg-[#D6A34A]/15 border border-[#D6A34A]/45 font-tactical text-xs font-bold uppercase tracking-[0.18em] text-[#EBC06D]">
                      v{latestUpdate.version} // {latestUpdate.tag}
                    </span>
                    <span className="font-tactical text-xs uppercase tracking-[0.16em] text-[#A0A3A8]">
                      {latestUpdate.date}
                    </span>
                  </div>
                  <h3 className="font-display text-3xl font-bold uppercase text-[#F3F3F3]">
                    {latestUpdate.title}
                  </h3>
                  <p className="text-sm sm:text-base text-[#D0D3D8] leading-relaxed">
                    {latestUpdate.summary}
                  </p>
                  {latestUpdate.body.length > 0 && (
                    <ul className="space-y-2 text-sm text-[#A0A3A8] border-t border-[#F3F3F3]/10 pt-4">
                      {latestUpdate.body.slice(0, 3).map((line, i) => (
                        <li key={i} className="flex items-start gap-2">
                          <span className="text-[#D6A34A] mt-0.5">▪</span>
                          <span>{line}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                  <button
                    type="button"
                    onClick={() => onNavigate('/updates')}
                    className="af-btn-secondary h-10 px-5 inline-flex items-center gap-2 text-xs"
                  >
                    VIEW ALL UPDATES
                    <ArrowRight className="w-3.5 h-3.5 text-[#D6A34A]" />
                  </button>
                </article>
              </Reveal>
            )}
          </div>

          {/* Verified Development Roadmap */}
          <div className="lg:col-span-6 space-y-6">
            <Reveal variant="mask">
              <div className="space-y-3">
                <div className="flex items-center gap-3">
                  <span className="h-[2px] w-10 bg-[#D6A34A]" />
                  <span className="font-tactical text-xs font-bold tracking-[0.24em] uppercase text-[#D6A34A]">
                    PRODUCTION TIMELINE
                  </span>
                </div>
                <h2 className="font-display text-5xl font-extrabold uppercase leading-[0.88] text-[#F3F3F3]">
                  DEVELOPMENT ROADMAP
                </h2>
              </div>
            </Reveal>

            <div className="space-y-4">
              {VERIFIED_ROADMAP.map((item, idx) => (
                <Reveal key={item.title} delayMs={idx * 90}>
                  <div className="bg-[#14161B] border border-[#F3F3F3]/12 p-6 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 font-tactical text-xs font-bold uppercase tracking-[0.18em] text-[#EBC06D]">
                        {item.status === 'COMPLETED' ? (
                          <CheckCircle2 className="w-3.5 h-3.5 text-[#D6A34A]" />
                        ) : item.status === 'ACTIVE' ? (
                          <Cpu className="w-3.5 h-3.5 text-[#D6A34A]" />
                        ) : (
                          <Clock className="w-3.5 h-3.5 text-[#A0A3A8]" />
                        )}
                        {item.tag}
                      </span>
                      <span className="font-tactical text-[11px] uppercase tracking-[0.16em] text-[#A0A3A8]">
                        {item.status}
                      </span>
                    </div>
                    <h3 className="font-display text-2xl font-bold uppercase text-[#F3F3F3]">
                      {item.title}
                    </h3>
                    <p className="text-sm text-[#A0A3A8] leading-relaxed">{item.detail}</p>
                  </div>
                </Reveal>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* 9. FINAL DEPLOYMENT CTA */}
      <section className="relative py-24 sm:py-28 bg-[#0C0D10] border-t border-[#F3F3F3]/10 overflow-hidden">
        <div
          className="absolute inset-0 pointer-events-none"
          style={{
            background:
              'radial-gradient(circle at 50% 50%, rgba(214, 163, 74, 0.12) 0%, rgba(12, 13, 16, 0) 65%)',
          }}
        />
        <div className="relative z-10 max-w-4xl mx-auto px-5 sm:px-8 text-center space-y-7">
          <Reveal variant="mask">
            <div className="inline-flex items-center gap-2 font-tactical text-xs font-bold uppercase tracking-[0.24em] text-[#D6A34A]">
              <Shield className="w-4 h-4" />
              READY FOR DEPLOYMENT
            </div>
            <h2 className="font-display text-5xl sm:text-7xl font-extrabold uppercase leading-[0.88] text-[#F3F3F3] mt-3">
              DROP INTO ASHFALL ISLAND
            </h2>
            <p className="text-base sm:text-lg text-[#A0A3A8] max-w-2xl mx-auto mt-4">
              Play directly in your browser via WebGL2 or download the official Windows (.exe) and Android (.apk) packages.
            </p>
          </Reveal>
          <div className="flex flex-wrap items-center justify-center gap-4 pt-2">
            <button
              type="button"
              onClick={() => onPlayBrowser()}
              className="af-btn-primary h-13 px-8 inline-flex items-center gap-2.5 text-base"
            >
              <Play className="w-4 h-4 fill-current" />
              PLAY IN BROWSER
            </button>
            <button
              type="button"
              onClick={() => onNavigate('/download')}
              className="af-btn-secondary h-13 px-8 inline-flex items-center gap-2.5 text-base"
            >
              <Download className="w-4 h-4 text-[#D6A34A]" />
              DOWNLOAD BUILDS (PC / APK)
            </button>
            <button
              type="button"
              onClick={() => onNavigate('/about')}
              className="af-btn-secondary h-13 px-6 inline-flex items-center gap-2 text-base"
            >
              <Users className="w-4 h-4 text-[#D6A34A]" />
              STUDIO BRIEFING
            </button>
          </div>
        </div>
      </section>
    </div>
  );
};
