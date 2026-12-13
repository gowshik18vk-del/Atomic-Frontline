import React from 'react';
import { AlertCircle, CheckCircle2, Download, Lock, Play } from 'lucide-react';
import type { User } from 'firebase/auth';
import type { BuildArtifact, BuildsState, DownloadProgressState, ReleaseRecord } from '../types';
import { formatBytes } from '../services/siteService';

interface DownloadPageProps {
  builds: BuildsState;
  releases: ReleaseRecord[];
  user: User | null;
  downloadProgress: DownloadProgressState;
  onRequestDownload: (build: BuildArtifact) => void;
  onPlayBrowser: (target?: string) => void;
  onOpenAuth: (reason?: string) => void;
}

export const DownloadPage: React.FC<DownloadPageProps> = ({
  builds,
  releases,
  user,
  downloadProgress,
  onRequestDownload,
  onPlayBrowser,
  onOpenAuth,
}) => {
  const renderBuildRow = (title: string, buttonLabel: string, build: BuildArtifact) => {
    const downloading = downloadProgress.activeSlot === build.slot;
    return (
      <div className="py-8 grid md:grid-cols-12 gap-6 items-start">
        <div className="md:col-span-8 space-y-3">
          <h3 className="font-display uppercase text-3xl font-bold">{title}</h3>
          {build.available ? (
            <dl className="grid sm:grid-cols-2 gap-x-8 gap-y-1.5 text-sm text-[#A0A3A8]">
              <div>
                Version <b className="text-[#F3F3F3] font-semibold">v{build.version}</b>
              </div>
              <div>
                Released <b className="text-[#F3F3F3] font-semibold">{build.releaseDate}</b>
              </div>
              <div>
                Size <b className="text-[#F3F3F3] font-semibold">{build.sizeLabel}</b>
              </div>
              <div className="break-all">
                File <b className="text-[#F3F3F3] font-semibold">{build.fileName}</b>
              </div>
            </dl>
          ) : (
            <p className="text-sm text-[#A0A3A8]">
              No file has been uploaded for this build yet.
            </p>
          )}

          <div className="text-xs text-[#A0A3A8] space-y-1 pt-1">
            <p className="text-[#F3F3F3] font-semibold uppercase tracking-wider">Requirements</p>
            <p>{build.minRequirement}</p>
            {build.systemRequirements.minimum.length > 0 && (
              <p>{build.systemRequirements.minimum.join(' · ')}</p>
            )}
          </div>

          {build.releaseNotes.length > 0 && (
            <ul className="text-sm text-[#F3F3F3]/80 space-y-1 pt-1">
              {build.releaseNotes.map((n, i) => (
                <li key={i}>• {n}</li>
              ))}
            </ul>
          )}
        </div>

        <div className="md:col-span-4 md:text-right">
          <button
            type="button"
            disabled={!build.available || downloading}
            onClick={() => onRequestDownload(build)}
            className="af-btn-primary h-12 px-7 text-base inline-flex items-center justify-center gap-2"
          >
            {!build.available ? (
              'COMING SOON'
            ) : downloading ? (
              `DOWNLOADING ${downloadProgress.percent}%`
            ) : (
              <>
                <Download className="w-4 h-4" />
                {user ? buttonLabel : `SIGN IN · ${buttonLabel}`}
              </>
            )}
          </button>
        </div>
      </div>
    );
  };

  return (
    <main className="mx-auto max-w-7xl px-5 sm:px-8 pt-36 pb-20 bg-[#101114] text-[#F3F3F3]">
      <header className="mb-14 flex flex-col lg:flex-row lg:items-end justify-between gap-6">
        <div>
          <h1 className="font-display font-bold uppercase leading-[0.86] text-6xl sm:text-8xl">
            DOWNLOAD CENTRE
          </h1>
          <p className="text-lg text-[#A0A3A8] mt-4">
            Official Windows PC (.exe) and Android (.apk) builds, or instant browser launch.
          </p>
        </div>

        <div className="flex items-center gap-4">
          {user ? (
            <span className="text-xs uppercase tracking-wider text-[#D6A34A] inline-flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4" />
              {user.displayName || user.email}
            </span>
          ) : (
            <button
              type="button"
              onClick={() => onOpenAuth('Sign in with Google to download official game files or launch Browser Play.')}
              className="af-btn-secondary h-11 px-5 text-sm inline-flex items-center gap-2"
            >
              <Lock className="w-3.5 h-3.5 text-[#D6A34A]" />
              SIGN IN TO DOWNLOAD
            </button>
          )}
        </div>
      </header>

      {(downloadProgress.activeSlot || downloadProgress.statusText || downloadProgress.error) && (
        <div
          className={`mb-12 p-5 border ${
            downloadProgress.error
              ? 'bg-red-950/40 border-red-500/40'
              : 'bg-[#181A1E] border-[#D6A34A]/50'
          } space-y-3`}
          role="status"
          aria-live="polite"
        >
          <div className="flex items-center justify-between gap-4 text-sm font-tactical uppercase tracking-wider">
            <span className="inline-flex items-center gap-2">
              {downloadProgress.error ? (
                <AlertCircle className="w-4 h-4 text-red-400" />
              ) : (
                <Download className="w-4 h-4 text-[#D6A34A]" />
              )}
              {downloadProgress.error || downloadProgress.statusText}
            </span>
            {downloadProgress.activeSlot && <span className="text-[#D6A34A]">{downloadProgress.percent}%</span>}
          </div>
          {downloadProgress.activeSlot && (
            <div className="h-1.5 bg-[#101114]">
              <div className="h-full bg-[#D6A34A] transition-all" style={{ width: `${downloadProgress.percent}%` }} />
            </div>
          )}
        </div>
      )}

      {/* WINDOWS PC (.EXE) */}
      <section className="grid lg:grid-cols-12 gap-10 border-t border-[#F3F3F3]/10 pt-12">
        <div className="lg:col-span-4 space-y-4">
          <h2 className="font-display font-bold uppercase leading-[0.88] text-5xl sm:text-6xl">
            WINDOWS PC
          </h2>
          <img
            src="/brand/key-visual.webp"
            alt="Atomic Frontline PC key art"
            className="w-full aspect-video object-cover object-[50%_20%] bg-[#181A1E]"
          />
        </div>
        <div className="lg:col-span-8 divide-y divide-[#F3F3F3]/10">
          {renderBuildRow('Windows Installer (.exe)', 'DOWNLOAD INSTALLER (.EXE)', builds.pcInstaller)}
          {renderBuildRow('Windows Portable (Standalone)', 'DOWNLOAD PORTABLE', builds.pcPortable)}
        </div>
      </section>

      {/* ANDROID (.APK) */}
      <section className="grid lg:grid-cols-12 gap-10 border-t border-[#F3F3F3]/10 pt-12 mt-16">
        <div className="lg:col-span-4 space-y-4">
          <h2 className="font-display font-bold uppercase leading-[0.88] text-5xl sm:text-6xl">
            ANDROID
          </h2>
          <img
            src="/assets/loading-firefight-poster.jpg"
            alt="Atomic Frontline Android key art"
            className="w-full aspect-video object-cover bg-[#181A1E]"
          />
        </div>
        <div className="lg:col-span-8 divide-y divide-[#F3F3F3]/10">
          {renderBuildRow('Android Package (.apk)', 'DOWNLOAD APK', builds.android)}
        </div>
      </section>

      {/* BROWSER CLIENT */}
      <section className="grid lg:grid-cols-12 gap-10 border-t border-[#F3F3F3]/10 pt-12 mt-16 items-center">
        <h2 className="lg:col-span-4 font-display font-bold uppercase leading-[0.88] text-5xl">
          BROWSER
        </h2>
        <div className="lg:col-span-5 text-sm text-[#A0A3A8] space-y-2">
          <p>
            Play Atomic Frontline directly in WebGL2 (auto-horizontal on mobile) without downloading any installer — including <b className="text-[#F3F3F3]">Clash Squad</b> with live AI voice teammates (Arin, Kiro, Niko, Rian).
          </p>
          <p className="text-xs font-mono text-[#D6A34A] break-all">
            Browser URL:{' '}
            <a
              href="https://atomic-frontline.vercel.app/play.html"
              target="_blank"
              rel="noopener noreferrer"
              className="underline hover:text-[#EBC06D]"
            >
              https://atomic-frontline.vercel.app/play.html
            </a>
          </p>
          <p className="text-xs font-mono text-[#D6A34A] break-all">
            Clash Squad (AI Voice):{' '}
            <a
              href="https://atomic-frontline.vercel.app/play.html?mode=strike-squad"
              target="_blank"
              rel="noopener noreferrer"
              className="underline hover:text-[#EBC06D]"
            >
              https://atomic-frontline.vercel.app/play.html?mode=strike-squad
            </a>
          </p>
        </div>
        <div className="lg:col-span-3 lg:text-right flex flex-col sm:flex-row lg:flex-col gap-2.5 lg:items-end">
          <button
            type="button"
            onClick={() => onPlayBrowser('/play.html?mode=strike-squad')}
            className="af-btn-primary h-12 px-6 text-sm inline-flex items-center justify-center gap-2"
          >
            <Play className="w-4 h-4 fill-current" />
            {user ? 'PLAY CLASH SQUAD (AI)' : 'SIGN IN & PLAY CLASH AI'}
          </button>
          <button
            type="button"
            onClick={() => onPlayBrowser('/play.html')}
            className="af-btn-secondary h-11 px-6 text-sm inline-flex items-center justify-center gap-2"
          >
            <Play className="w-4 h-4 fill-current text-[#D6A34A]" />
            {user ? 'PLAY IN BROWSER' : 'SIGN IN & PLAY'}
          </button>
        </div>
      </section>

      {/* VERSION HISTORY */}
      <section className="mt-20 pt-12 border-t border-[#F3F3F3]/10">
        <h2 className="font-display font-bold uppercase leading-[0.88] text-4xl sm:text-5xl mb-8">
          VERSION HISTORY
        </h2>

        {releases.length === 0 ? (
          <p className="bg-[#181A1E] text-[#A0A3A8] p-8 max-w-xl">No versions have been published yet.</p>
        ) : (
          <div className="divide-y divide-[#F3F3F3]/10">
            {releases.map((rel) => (
              <article key={rel.id} className="py-6 grid md:grid-cols-12 gap-4 items-center">
                <div className="md:col-span-3">
                  <p className="font-display uppercase text-2xl font-bold text-[#D6A34A]">v{rel.version}</p>
                  <p className="text-xs text-[#A0A3A8]">
                    {rel.releaseDate} · {rel.platformLabel} ({rel.formatLabel})
                  </p>
                </div>
                <div className="md:col-span-6 text-sm text-[#F3F3F3]/85">
                  <p className="font-mono text-xs text-[#A0A3A8] mb-1">
                    {rel.fileName} · {rel.sizeLabel || formatBytes(rel.sizeBytes)}
                  </p>
                  <p>{rel.releaseNotes[0] || 'Official release build.'}</p>
                </div>
                <div className="md:col-span-3 md:text-right">
                  {rel.downloadUrl && (
                    <button
                      type="button"
                      onClick={() => {
                        const url = rel.downloadUrl || '';
                        onRequestDownload({
                          slot: rel.slot,
                          available: true,
                          comingSoon: false,
                          fileName: rel.fileName,
                          version: rel.version,
                          sizeBytes: rel.sizeBytes,
                          sizeLabel: rel.sizeLabel || formatBytes(rel.sizeBytes),
                          releaseDate: rel.releaseDate,
                          minRequirement: '',
                          systemRequirements: { minimum: [], recommended: [] },
                          releaseNotes: rel.releaseNotes,
                          downloadUrl: url,
                          source: url.startsWith('/api/') ? 'local' : 'firebase',
                        });
                      }}
                      className="af-btn-secondary h-10 px-4 text-xs"
                    >
                      DOWNLOAD {rel.formatLabel.toUpperCase()}
                    </button>
                  )}
                </div>
              </article>
            ))}
          </div>
        )}
      </section>
    </main>
  );
};
