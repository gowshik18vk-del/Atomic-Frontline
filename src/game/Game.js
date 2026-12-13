import * as THREE from 'three';
import { Renderer } from '../render/Renderer.js';
import { Effects } from '../render/Effects.js';
import { Perf } from '../render/Perf.js';
import { lodReady, lodCacheLoad, lodCacheSave, installShadowProxyLayer, consolidateStaticShadows } from '../render/Lod.js';
import { BotOcclusion } from '../render/Occlusion.js';
import { LightPool } from '../render/LightPool.js';
import { StaticShadowCache } from '../render/ShadowCache.js';
import { Pvs } from '../render/Pvs.js';
import { AdaptiveQuality } from '../render/Adaptive.js';
import { Physics, G } from '../core/Physics.js';
import { Input } from '../core/Input.js';
import { Audio } from '../core/Audio.js';
import { Assets } from '../core/Assets.js';
import { Materials } from '../world/Materials.js';
import { Level, LEVEL_HDRI } from '../world/Level.js';
import { Ambience } from '../world/Ambience.js';
import { Player } from './Player.js';
import { FPCamera } from './FPCamera.js';
import { Weapon } from './weapons/Weapon.js';
import { WEAPONS } from './weapons/WeaponDefs.js';
import { fxFor } from '../config/WeaponFx.js';
import { GunModels } from './weapons/GunModels.js';
import { ViewModel } from './weapons/ViewModel.js';
import { Ballistics, applySpread } from './Ballistics.js';
import { Bot, BOT_LOADOUTS } from './bots/Bot.js';
import { CharacterTemplate } from './bots/Character.js';
import { PlayerBody } from './PlayerBody.js';
import { Navigation } from './bots/Navigation.js';
import { Match, resolveModeKey } from './Match.js';
import { HUD } from '../ui/HUD.js';
import { VirtualCursor } from '../ui/VirtualCursor.js';
import { ClashSquadCoordinator } from '../ai/ClashSquadCoordinator.js';
import { ClashSquadCommsUI } from '../ui/ClashSquadCommsUI.js';
import { HudLayoutManager } from './HudLayout.js';
import { HudLayoutApplier } from './HudLayoutApplier.js';
import { DEG, clamp, rand } from '../core/MathUtil.js';
import { AimRecoil } from './weapons/Recoil.js';
import { Airdrop } from './Airdrop.js';
import { VehicleManager } from './VehiclePhysics.js';
import { Lobby } from './Lobby.js';
import { LootDrops } from './LootDrops.js';
import { MapLoot } from './MapLoot.js';
import { CinematicOverview } from './CinematicOverview.js';
import { Inventory } from './Inventory.js';
import { SpawnManager } from './SpawnManager.js';
import { ZoneCircle } from './ZoneCircle.js';
import { isBattleRoyaleMap } from '../config/lobby.js';

const SAMPLE_SETS = ['m4a1', 'ak74', 'scarl', 'mp5a5', 'vss', 'awm', 'm24', 'p226', 'm1911', 'shotgun'];
// Grenades are short-lived and visually identical: share the sphere/material so throwing one never creates GPU
// resources that outlive the mesh (the old per-throw material + geometry were never disposed).
const GRENADE_GEO = new THREE.SphereGeometry(0.05, 12, 8);
const GRENADE_MAT = new THREE.MeshStandardMaterial({ color: 0x3a4430, roughness: 0.6, metalness: 0.3 });
// Scratch vectors for the grenade integrator (no per-frame allocation).
const _gDir = new THREE.Vector3(), _gN = new THREE.Vector3(), _gT = new THREE.Vector3(), _gP = new THREE.Vector3(), _gAxis = new THREE.Vector3();
const _gUp = new THREE.Vector3(0, 1, 0), _gDown = new THREE.Vector3(0, -1, 0);
const GRENADE_R = 0.07; // contact radius for bounce / rest / rolling

export class Game {
  static RESPAWN_MIN = 1.6;
  static RESPAWN_AUTO = 4.5;
  static FUSE = 3.2;

  constructor(canvas, settings) {
    this.canvas = canvas;
    this.settings = settings;
    this.time = 0;
    this.actors = [];
    this.bots = [];
    this.grenades = 2;
    this.supplies = { medkit: 0, bandage: 0 };
    this.grenadeObjs = [];
    this.uavTime = 0;
    this.paused = true;
    this.started = false;
    this.breath = 1;
    this.aimRecoil = new AimRecoil(); // real aim recoil (pull-down, partial settle); visual kick is fpcam/viewmodel
    this.frame = 0;
    this.matchStats = Game.freshStats();
    this.mode = { teams: true, name: 'TEAM DEATHMATCH', score: [0, 0], timeLeft: 600, scoreLimit: 50, friendlyFire: false };
    this.selectedMap = 'dockyard'; // 'dockyard' | 'airdrop'
    this.airdrop = null;
    this.lobby = null;
    this.cinematicOverview = null;
    this.inventorySystem = null;
    this.spawnManager = null;
    this.zoneCircle = null;
  }

  async init(onProgress) {
    const s = this.settings;
    onProgress?.(0.02, 'INITIALIZING GAME ENGINE', 'Setting up WebGL 2.0 Renderer & display viewport...');
    this.renderer = new Renderer(this.canvas, s);
    this.perf = new Perf(this); window.__perf = this.perf;
    // Perf: cached static sun shadow (render/ShadowCache.js); must wrap shadowMap.render before the proxy layer.
    this.shadowCache = new StaticShadowCache(this.renderer.renderer, this.renderer.scene);
    installShadowProxyLayer(this.renderer.renderer);
    this.perf.mark('renderer');
    this.input = new Input(this.canvas);
    this.audio = new Audio();
    onProgress?.(0.08, 'INITIALIZING GAME ENGINE', 'Compiling Rapier physics WASM & collision solvers...');
    this.physics = await Physics.create();
    this.perf.mark('physics');
    onProgress?.(0.15, 'INITIALIZING GAME ENGINE', 'Core engine & audio DSP initialized.');

    onProgress?.(0.16, 'LOADING GAME ASSETS', 'Initializing 3D asset pipeline...');
    this.assets = new Assets(this.renderer.renderer, s);
    this.assets.onProgress = (ratio, label) => {
      const assetProgress = 0.16 + Math.min(1, Math.max(0, ratio)) * 0.58;
      const cleanLabel = (label && typeof label === 'string')
        ? (label.split('/').filter(Boolean).pop()?.replace(/\.(glb|gltf|jpg|hdr|webp|ogg)$/, '') || 'sector assets')
        : 'sector assets';
      onProgress?.(assetProgress, 'LOADING GAME ASSETS', `Loading ${cleanLabel}...`);
    };

    this.materials = new Materials(this.assets);
    this.level = new Level(this, this.materials);
    this.gunModels = new GunModels(this.assets);
    const [hdr] = await Promise.all([
      this.assets.hdri(LEVEL_HDRI),
      this.materials.load(),
      this.level.loadProps(this.assets),
      // FP rigs: only the player's loadout before the menu; the rest stream in after init (see below).
      this.gunModels.load([this.settings.loadout.primary, this.settings.loadout.secondary].map((id) => WEAPONS[id]?.model).filter(Boolean)),
      this.assets.model('soldier', 'models/characters/soldier.glb'),
      this.assets.model('soldierTac', 'models/characters/soldier_tac.glb'),
      lodReady,
      lodCacheLoad(),
    ]);
    this.perf.mark('assets loaded');

    // Stage 3: LOADING PLAYER DATA
    onProgress?.(0.76, 'LOADING PLAYER DATA', 'Validating operator profile and combat loadout...');
    // Firebase session restore (setPersistence + getRedirectResult) is a network round trip and is NOT needed to
    // build the world. Menu._initializeAuth() performs the very same restore once the menu exists, so waiting for
    // it here only delayed the loader by one request.
    onProgress?.(0.80, 'LOADING PLAYER DATA', 'Player profile and custom configurations loaded.');

    // Stage 4: PREPARING ENVIRONMENT
    onProgress?.(0.84, 'PREPARING ENVIRONMENT', 'Constructing sector architecture and tactical props...');
    await new Promise((r) => setTimeout(r, 0));
    this.level.build();
    this.level.placeProps();
    this.level.placeAshfallProps();
    this.level.setupEnvironment(hdr);
    for (const mapGroup of Object.values(this.level.mapGroups)) {
      const wasVisible = mapGroup.visible;
      mapGroup.visible = true;
      consolidateStaticShadows(mapGroup); // perf: per-map static shadow casters (~70 draws -> a handful)
      mapGroup.visible = wasVisible;
    }
    this.shadowCache.light = this.level.sun; this.shadowCache.invalidate();
    // The Renderer applied settings before the level's sun existed; re-apply now so quality + persisted adaptive
    // step-downs select the sun shadow-map size from QUALITY_PRESETS instead of the Level's initial default.
    this.renderer.applySettings();

    onProgress?.(0.88, 'PREPARING ENVIRONMENT', 'Calculating Potentially Visible Sets (PVS)...');
    this.pvs = new Pvs(this);
    await this.pvs.load();
    this.renderer.viewScene.environment = this.renderer.scene.environment;
    this.renderer.viewScene.environmentIntensity = 0.9;
    this.perf.tag(this.renderer.scene, 'level'); this.perf.mark('level built');

    onProgress?.(0.92, 'PREPARING ENVIRONMENT', 'Activating war-zone environmental soundscape...');
    this.ambience = new Ambience(this);
    await this.ambience.init();
    this.perf.tag(this.renderer.scene, 'ambience'); this.perf.mark('ambience');

    // Stage 5: INITIALIZING GAME SYSTEMS
    onProgress?.(0.94, 'INITIALIZING GAME SYSTEMS', 'Generating tactical AI navmesh & patrol waypoints...');
    await new Promise((r) => setTimeout(r, 0));
    this.nav = await Navigation.create(this.level);
    this.perf.mark('navmesh');

    onProgress?.(0.96, 'INITIALIZING GAME SYSTEMS', 'Rigging Hero Operative with cybernetic combat gear...');
    this.effects = new Effects(this);
    this.ballistics = new Ballistics(this);
    this.player = new Player(this);
    this.player.stats = { kills: 0, deaths: 0, assists: 0, score: 0 };
    this.fpcam = new FPCamera(this.renderer.camera, this.renderer.viewCamera, s);
    this.viewmodel = new ViewModel(this, this.gunModels);
    this.charTemplate = new CharacterTemplate(this.assets.models.soldier, this.gunModels, this.assets.models.soldierTac);
    this.charTemplate.camera = this.renderer.camera; // perf: render-time body LOD (Lod.DistanceLod)
    this.botOcclusion = new BotOcclusion(this);
    this.hud = new HUD(this);
    this.hud.show(false);
    this.clashAi = new ClashSquadCoordinator(this);
    this.clashCommsUi = new ClashSquadCommsUI(this.hud.root, this.clashAi);
    this.clashAi.attachUI(this.clashCommsUi);
    // ---------------------------------------------------------------- in-match cursor + custom HUD
    // The virtual cursor keeps pointer lock (so camera look never breaks) while still allowing HUD clicks.
    this.virtualCursor = new VirtualCursor({ element: this.canvas, settings: s });
    this.hudLayout = new HudLayoutManager({
      settings: s,
      onApply: (layout) => this.hudLayoutApplier?.apply(layout),
    });
    this.hudLayoutApplier = new HudLayoutApplier(this.hud.root);
    this.hudLayout.loadLocal();
    this.hudLayoutApplier.apply(this.hudLayout.layout);
    // Wire the summon key + mode from the persisted settings.
    this.input.setCursorMode(s.cursorMode === 'toggle' ? 'toggle' : 'hold');
    this.input.setCursorKey(s.cursorKey || 'AltLeft');
    this.input.onCursorChange = (active) => {
      if (active) this.virtualCursor.show(); else this.virtualCursor.hide();
      // While the cursor is up the camera and the trigger must not respond.
      if (active) this._cursorLookGuard = true; else this._cursorLookGuard = false;
    };
    this.match = new Match(this);
    this.airdrop = new Airdrop(this);
    this.vehicles = new VehicleManager(this);
    this.lobby = new Lobby(this);
    this.lootDrops = new LootDrops(this);
    this.mapLoot = new MapLoot(this);
    this.cinematicOverview = new CinematicOverview(this);
    this.inventorySystem = new Inventory(this);
    this.spawnManager = new SpawnManager(this);
    this.zoneCircle = new ZoneCircle(this);
    this._wirePlayerEvents();
    this.buildLoadout();
    this.lobby.initCharacters(this.charTemplate, this.gunModels);
    this.perf.tag(this.renderer.scene, 'effects+viewmodel');
    // Perf: N physical point lights (by quality) stand in for every logical PointLight (render/LightPool.js).
    this.lightPool = new LightPool(this.renderer.scene, this.renderer.camera, 8);
    this.lightPool.adopt();
    this.renderer.onFeatures = (f) => this.applyGraphicsFeatures(f);
    this.adaptive = new AdaptiveQuality(this);
    this.applyGraphicsFeatures(this.renderer.features);

    // Stage 6: FINALIZING
    onProgress?.(0.98, 'FINALIZING', 'Pre-compiling shaders and calibrating viewports...');
    this.level.applyInteriorOcclusion();
    this.renderer.primeShadows();
    this.perf.mark('systems');
    setInterval(lodCacheSave, 10000); // persist newly computed LODs (menu, match start) in the background (perf)

    onProgress?.(1.0, 'FINALIZING', 'Deployment ready. Welcome to Atomic Frontline.');
  }

  /**
   * Warm the GPU pipeline for the camera that is actually on screen.
   *
   * Measured on ANGLE/D3D11 (AMD Radeon iGPU, `tools/qa/load_poll_probe.mjs`): `KHR_parallel_shader_compile`
   * reports a program as COMPLETE once the GLSL→HLSL translation is done, but the D3D shader object is only built
   * on first *use* — 95 first uses cost 32 s of `getProgramParameter(ACTIVE_UNIFORMS)` blocking, i.e. the first
   * drawn frame froze the main thread for 28–34 s *after* the loader had already been removed.
   * `renderer.compileAsync()` returns early on this driver, so it cannot help.
   *
   * Draw the scene through the real composer (world + viewmodel + post) in chunks so the progress bar keeps
   * moving, and call it only once the menu has positioned the camera (main.js) — otherwise the frustum culls the
   * very materials that the first real frame needs.
   */
  async warmShaders(onProgress) {
    const R = this.renderer, rr = R.renderer, sm = rr.shadowMap;
    // Everything that appears for the first time in a match has to be drawn once behind the loader:
    // on ANGLE/D3D11 the first draw of a program blocks the main thread until the D3D pipeline is
    // built (~0.5–1 s each on integrated GPUs). Previously that was the first match frame: 17–24 s
    // of frozen gameplay, audio and UI. Draw temporary copies of all match-only actors here instead.
    const warmActors = [], warmWeapons = [];
    const cam = R.camera;
    const fwd = new THREE.Vector3();
    cam.getWorldDirection(fwd);
    const base = cam.position.clone().addScaledVector(fwd, 3.2);

    // Load every gun rig up front (the menu used to stream them into the first match, so new bot
    // weapons popped in — and compiled — mid-match). Cached promise: finishStartup() reuses it.
    onProgress?.(0.05);
    try {
      await this.gunModels?.loadRest?.();
      this._rigsReady = true;
    } catch (error) {
      console.warn('gun rig warmup failed', error?.message || error);
    }

    if (this.charTemplate?.instance) {
      const warmChars = [];
      for (const team of [0, 1]) {
        try {
          const model = this.charTemplate.instance(team);
          model.root.position.copy(base).add(new THREE.Vector3(team ? 0.9 : -0.9, 0, 0));
          model.root.rotation.y = cam.rotation.y + Math.PI;
          // addBot() patches bot materials through applyIndoor() and that changes the program cache key
          // ("|pbclip"); do it here too, or the pre-compiled body programs are discarded on match start.
          model.root.traverse((o) => {
            if (!o.isMesh) return;
            for (const m of Array.isArray(o.material) ? o.material : [o.material]) this.materials.applyIndoor(m);
            o.frustumCulled = false;
          });
          R.scene.add(model.root);
          warmActors.push(model.root);
          warmChars.push(model);
        } catch (error) {
          console.warn('character shader warmup failed', error?.message || error);
        }
      }
      // Third-person weapon LODs: one of every bot loadout, so random loadouts never compile mid-match.
      let n = 0;
      for (const lo of BOT_LOADOUTS) {
        const actor = warmChars[n++ % Math.max(1, warmChars.length)];
        if (!actor) break;
        try {
          actor.attachWeapon({ weapon: new Weapon(lo.w, lo.att, null), isPlayer: false, game: this });
          const wrap = actor.weaponObj;
          if (!wrap) continue;
          actor.root.remove(wrap);
          actor.weaponObj = null; // don't let the next attach detach a wrap we kept in the scene
          wrap.position.copy(base).add(new THREE.Vector3(-1.5 + (n % 5) * 0.7, 0.9, 0.8));
          R.scene.add(wrap);
          warmWeapons.push(wrap);
        } catch (error) {
          console.warn('weapon shader warmup failed', lo.w, error?.message || error);
        }
      }
    }

    // Full-body player actor: created lazily in ViewModel.update during the first match, so its
    // clipped (|pbclip) material variants also used to compile on the first live frame.
    let warmBody = null;
    try {
      if (this.viewmodel && !this.viewmodel.body && (this.settings?.quality ?? 2) >= 1) {
        warmBody = new PlayerBody(this);
        this.viewmodel.body = warmBody;
        warmBody.ch.root.position.copy(base);
        warmBody.ch.root.visible = true;
      }
    } catch (error) {
      console.warn('player body shader warmup failed', error?.message || error);
    }
    const vm = this.viewmodel;
    const vmHolder = vm?.holder;
    const vmWasVisible = vmHolder?.visible ?? false;
    const vmShadowWas = { on: vm?.vmShadowOn, sun: vm?.vmSun?.castShadow };
    // The live frame loop keeps running between warm-up chunks (the loader is a DOM overlay), and it
    // hides the viewmodel and player body whenever a match is not started. Re-show them before every
    // warm draw, otherwise their programs are never compiled even though they are in the scene.
    // ViewModel._updateLighting also switches receiveShadow/castShadow on for the rig during a match,
    // and receiving shadows is part of the program key — so the warm draws need the same flags.
    const showWarmExtras = () => {
      if (vmHolder) vmHolder.visible = true;
      if (warmBody) warmBody.ch.root.visible = true;
      if (vm?.rig?.root) {
        vm.rig.root.visible = true;
        vm.rig.root.traverse((o) => {
          if (!o.isMesh) return;
          const basic = o.material?.isMeshBasicMaterial || o.material?.transparent;
          o.castShadow = !basic;
          o.receiveShadow = !basic;
        });
        vm.reloadArms?.traverse((o) => { if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; } });
      }
      if (vm?.vmSun) vm.vmSun.castShadow = true;
      if (vm) vm.vmShadowOn = true;
      // addMergedShadowProxy() leaves only the proxy casting, so the merged LOD meshes' depth programs
      // (used when a live bot's LOD swaps in) would otherwise link on the first match frame. Make every
      // warm gun part cast for the warm shadow pass; it is restored when the temporary wraps are removed.
      for (const wrap of warmWeapons) wrap.traverse((o) => { if (o.isMesh) o.castShadow = true; });
    };
    showWarmExtras();

    // On the home/lobby page Menu.renderPage() hides the whole world so only the lobby podium shows.
    // Warm-up chunks would otherwise skip every map prop, leaving their programs to compile when the
    // player first looks around a live match.
    const levelGrp = this.level?.group;
    const levelWasVis = levelGrp?.visible ?? false;
    if (levelGrp) levelGrp.visible = true;

    // The lobby adds its own spot/rim/fill lights to the scene. Leaving them on makes every warmed
    // program carry NUM_SPOT_LIGHTS=1, while a live match has none — so the first match frame still
    // compiled a duplicate set of character/weapon programs. Warm with the lobby hidden, i.e. in the
    // exact light configuration the match uses.
    const lobbyGrp = this.lobby?.group;
    const lobbyWasVis = lobbyGrp?.visible ?? false;
    if (lobbyGrp) lobbyGrp.visible = false;

    // Temporarily reveal ashfall terrain/water/aircraft/sky during warmup so their D3D11 shaders
    // compile behind the loading screen instead of hitching when a Battle Royale match starts.
    const ashGrp = this.level?.mapGroups?.ashfall;
    const ashWasVis = ashGrp?.visible ?? false;
    const skySys = this.level?.skySystem;
    const skyWasVis = skySys?.mesh?.visible ?? false;
    // NOTE: do not reveal the airdrop plane here. Its landing spotlights are real lights; while they
    // are visible every material compiles with NUM_SPOT_LIGHTS=1, which a normal (plane-less) match
    // never uses — the exact mismatch that kept recompiling every character/weapon program.
    if (ashGrp) ashGrp.visible = true;
    if (skySys) skySys.setVisible(true);

    // Every program that a match can need is linked in parallel here (KHR_parallel_shader_compile).
    // Drawing one program at a time used to block the main thread for ~0.5–1 s per program: 70+ s of
    // loader. compileAsync links them concurrently and only fetches each uniform table once its program
    // is ready, which measured ~2 s for the whole world. Render into the composer's buffer so the cache
    // keys match the linear colour space of the effect chain; a direct-to-canvas compile would build
    // useless sRGB duplicates.
    const prevAuto = sm.autoUpdate;
    // Depth/shadow programs are only linked by a real shadow map pass, and that pass culls per object
    // in the sun's frustum. The standalone warm weapons sit near the lobby camera and the map's own
    // static shadow casters sit elsewhere, so their depth variants used to link on the first live
    // frame. Disable culling for the warm shadow frame; positions are unchanged.
    const cullState = [];
    R.scene.traverse((o) => {
      if (!(o.isMesh || o.isPoints || o.isLine || o.isSprite) || !o.frustumCulled) return;
      cullState.push(o);
      o.frustumCulled = false;
    });
    const cleanup = () => {
      for (const root of warmActors) R.scene.remove(root);
      for (const wrap of warmWeapons) R.scene.remove(wrap);
      for (const o of cullState) o.frustumCulled = true;
      if (vmHolder) vmHolder.visible = vmWasVisible;
      if (warmBody) warmBody.ch.root.visible = false;
      if (lobbyGrp) lobbyGrp.visible = lobbyWasVis;
      if (levelGrp) levelGrp.visible = levelWasVis;
      if (ashGrp) ashGrp.visible = ashWasVis;
      if (skySys) skySys.setVisible(skyWasVis);
      if (vm) { vm.vmShadowOn = vmShadowWas.on; if (vm.vmSun) vm.vmSun.castShadow = vmShadowWas.sun; }
      sm.autoUpdate = prevAuto;
    };
    onProgress?.(0.25);
    try {
      sm.autoUpdate = false; sm.needsUpdate = false;
      const target = R.composer.inputBuffer;
      const prevT = rr.getRenderTarget();
      showWarmExtras();
      rr.setRenderTarget(target);
      await rr.compileAsync(R.scene, R.camera);
      // Re-bind: the menu keeps rendering while the promise is pending, and the viewmodel may be
      // composited through the FSR output path (also a linear target).
      rr.setRenderTarget(target);
      await rr.compileAsync(R.viewScene, R.viewCamera);
      // The live viewmodel path can run with its sun shadow on or off (quality/adaptive settings);
      // both variants are keyed separately, so link the other one here too.
      if (vm?.vmSun) {
        const cast = vm.vmSun.castShadow;
        vm.vmSun.castShadow = false;
        rr.setRenderTarget(target);
        await rr.compileAsync(R.viewScene, R.viewCamera);
        vm.vmSun.castShadow = cast;
      }
      rr.setRenderTarget(prevT);
      onProgress?.(0.7);
      // One real frame with shadows links the depth/shadow and post-processing programs. The static
      // shadow cache bakes on its first frame (static map casters only) — and it currently holds an
      // empty bake from the lobby, where level.group is hidden — so force a re-bake, then draw a
      // second frame for the dynamic casters (bot guns' merged shadow proxies, ambience, ...).
      this.shadowCache?.invalidate();
      sm.needsUpdate = true;
      showWarmExtras();
      R.composer.render(0);
      sm.needsUpdate = true;
      showWarmExtras();
      R.composer.render(0);
      onProgress?.(0.95);
    } catch (error) {
      console.warn('shader compile warmup failed', error?.message || error);
    } finally {
      cleanup();
      this.perf.mark('shaders compiled');
    }
    onProgress?.(1);
  }

  finishStartup() {
    // 13 MB of first-person weapon rigs and ~74 audio samples are not needed to show the menu; start them only
    // after the loader is gone so they never compete with the critical path.
    this.gunModels?.loadRest?.().then(() => { this._rigsReady = true; }).catch(() => {});
    this.loadSounds().catch((error) => console.warn('sound warmup failed', error));
  }

  async loadSounds() {
    const a = this.audio;
    const jobs = [];
    for (const g of SAMPLE_SETS) {
      jobs.push(a.load(`${g}_near`, `./assets/audio/guns/${g}_player_near.ogg`));
      jobs.push(a.load(`${g}_world`, `./assets/audio/guns/${g}_world.ogg`));
      if (g !== 'shotgun') jobs.push(a.load(`${g}_far`, `./assets/audio/guns/${g}_enemy_distant.ogg`));
    }
    for (const f of ['ak_magin', 'ak_magout', 'ak_rack', 'bolt_back', 'bolt_fwd', 'pistol_dry', 'pistol_magin', 'pistol_magout', 'pistol_slide', 'rifle_boltdrop', 'rifle_dry', 'rifle_magin', 'rifle_magout', 'rifle_rack', 'shotgun_pump', 'shotgun_shell', 'switch']) {
      jobs.push(a.load(f, `./assets/audio/foley/${f}.ogg`));
    }
    for (let i = 0; i < 5; i++) {
      jobs.push(a.load('step_concrete', `./assets/audio/steps/footstep_concrete_00${i}.ogg`));
      jobs.push(a.load('step_wood', `./assets/audio/steps/footstep_wood_00${i}.ogg`));
      jobs.push(a.load('step_dirt', `./assets/audio/steps/footstep_grass_00${i}.ogg`));
      jobs.push(a.load('step_metal', `./assets/audio/steps/footstep_carpet_00${i}.ogg`));
      jobs.push(a.load('imp_metal', `./assets/audio/impacts/impact_metal_light_00${i}.ogg`));
      jobs.push(a.load('imp_wood', `./assets/audio/impacts/impact_wood_light_00${i}.ogg`));
      jobs.push(a.load('imp_concrete', `./assets/audio/impacts/impact_generic_light_00${i}.ogg`));
      jobs.push(a.load('imp_dirt', `./assets/audio/impacts/impact_soft_medium_00${i}.ogg`));
      jobs.push(a.load('imp_flesh', `./assets/audio/impacts/impact_punch_medium_00${i}.ogg`));
      jobs.push(a.load('imp_glass', `./assets/audio/impacts/impact_glass_light_00${i}.ogg`));
    }
    // UI / feedback layer (Kenney, CC0).
    const ui = { ui_tick: ['tick_001', 'tick_002'], ui_hover: ['select_001', 'select_002'], ui_click: ['click_001'], ui_medal: ['confirmation_001'], ui_streak: ['confirmation_003'] };
    for (const [k, files] of Object.entries(ui)) for (const f of files) jobs.push(a.load(k, `./assets/audio/ui/${f}.ogg`));
    for (let i = 0; i < 5; i++) {
      jobs.push(a.load('kill_thud', `./assets/audio/impacts/impact_punch_heavy_00${i}.ogg`));
      jobs.push(a.load('expl_crunch', `./assets/audio/explosion/explosionCrunch_00${i}.ogg`));
    }
    for (let i = 0; i < 3; i++) jobs.push(a.load('imp_metal_heavy', `./assets/audio/impacts/impact_metal_heavy_00${i}.ogg`));
    for (let i = 0; i < 2; i++) jobs.push(a.load('expl_low', `./assets/audio/explosion/lowFrequency_explosion_00${i}.ogg`));
    await Promise.all(jobs);
  }

  static freshStats() {
    return { shots: 0, hits: 0, headshots: 0, damage: 0, bestStreak: 0, medals: {}, xp: 0 };
  }

  // ------------------------------------------------------------------ loadout
  /**
   * Graphics features owned outside the Renderer (render owner; Renderer.computeFeatures): point-light pool size,
   * viewmodel probe / sun shadow, material cohesion path, fog, transparent particles. Called on every applySettings.
   */
  applyGraphicsFeatures(f) {
    if (!f) return;
    this.lightPool?.setActive(f.lights ?? 6);
    this.viewmodel?.applyFeatures?.(f);
    Materials.unify.uUnifyMode.value = f.unify === 'off' ? 2 : f.unify === 'lite' ? 1 : 0;
    const scene = this.renderer.scene;
    if (scene.fog) this._fog = scene.fog;
    const fog = f.fog === false ? null : this._fog ?? null;
    if (scene.fog !== fog) scene.fog = fog;
    // Transparent particles (benchmark toggle): moved off layer 0 so no camera draws them; systems keep updating.
    const partsOn = f.particles !== false;
    if (partsOn !== (this._particlesOn ?? true)) {
      this._particlesOn = partsOn;
      if (!partsOn) {
        this._hiddenParticles = [];
        scene.traverse((o) => {
          const m = o.material;
          if (!m || Array.isArray(m) || !m.transparent || !o.layers.isEnabled(0)) return;
          if (o.isPoints || o.isSprite || m.blending === THREE.AdditiveBlending || (m.isShaderMaterial && !m.depthWrite)) { o.layers.disable(0); this._hiddenParticles.push(o); }
        });
      } else {
        for (const o of this._hiddenParticles || []) o.layers.enable(0);
        this._hiddenParticles = null;
      }
    }
  }

  buildLoadout() {
    const lo = this.settings.loadout;
    const mk = (id) => {
      const att = { ...(WEAPONS[id].defaults || {}), ...(lo.attachments?.[id] || {}) };
      const w = new Weapon(id, att, this.player);
      this._wireWeapon(w);
      return w;
    };
    this.inventory = [mk(lo.primary), mk(lo.secondary)];
    this.slot = 0;
    this.currentWeapon = this.inventory[0];
    this.viewmodel.setWeapon(this.currentWeapon);
    this.currentWeapon.equip();
  }

  applyLoadoutChange() {
    // Called from gunsmith. Rebuild weapons, keep player alive. FP rigs load on demand (streamed after init).
    const lo = this.settings.loadout;
    const need = [lo.primary, lo.secondary].map((id) => WEAPONS[id]?.model).filter(Boolean);
    if (!this.gunModels.has(need)) {
      const tok = (this._loadoutTok = (this._loadoutTok || 0) + 1);
      this.gunModels.ensure(need).then(() => { if (tok === this._loadoutTok) this.applyLoadoutChange(); });
      return;
    }
    for (const w of this.inventory || []) this.viewmodel.invalidate(w.id);
    this.buildLoadout();
  }

  _wireWeapon(w) {
    const a = this.audio;
    const fam = () => (w.stats.pistol ? 'pistol' : w.stats.pose === 'ak74' ? 'ak' : 'rifle');
    w.on('reloadStart', (type) => {
      if (type === 'shell') return;
      const f = fam();
      const dur = type === 'empty' ? w.stats.emptyReload : w.stats.tacReload;
      a.play(`${f}_magout`, { volume: 0.6, when: dur * 0.18 });
      a.play(`${f}_magin`, { volume: 0.7, when: dur * 0.68 });
      if (type === 'empty') a.play(f === 'pistol' ? 'pistol_slide' : f === 'ak' ? 'ak_rack' : 'rifle_boltdrop', { volume: 0.7, when: dur * 0.86 });
      a.click('cloth', null, 0.5);
      this.alertBots(this.player, 10);
    });
    w.on('shellIn', () => { a.play('shotgun_shell', { volume: 0.6 }); this.viewmodel.shellInsert(); });
    w.on('pump', () => { a.play('shotgun_pump', { volume: 0.7, when: 0.08 }); this._ejectShell(true, 0.18); });
    w.on('bolt', () => { a.play('bolt_back', { volume: 0.6, when: 0.1 }); a.play('bolt_fwd', { volume: 0.6, when: w.stats.boltTime * 0.5 }); this._ejectShell(false, w.stats.boltTime * 0.35); });
    w.on('dry', () => a.play(w.stats.pistol ? 'pistol_dry' : 'rifle_dry', { volume: 0.6 }));
    w.on('modeChange', () => a.play('switch', { volume: 0.5 }));
    w.on('equip', () => a.click('equip', null, 0.5));
    w.on('melee', () => a.click('cloth', null, 0.9));
  }

  _wirePlayerEvents() {
    const p = this.player;
    p.events.onLand = (fall) => {
      this.fpcam.land(fall);
      this.viewmodel.landY.impulse(-fall * 0.05);
      if (fall > 3) this.audio.footstep(null, this.level.surfaceAt(p.position), Math.min(1.2, fall * 0.12));
    };
    p.events.onStep = (surface, vol) => this.audio.footstep(null, surface, vol);
    p.events.onJump = () => this.audio.click('cloth', null, 0.6);
    p.events.onMantle = () => { this.audio.click('cloth', null, 0.9); this.audio.footstep(null, 'concrete', 0.5); };
    p.events.onSlide = () => {
      this.audio.click('cloth', null, 1.15);
      this.audio.footstep(null, this.level.surfaceAt(p.position), 0.75);
      this.fpcam.addTrauma(0.09);
      this.fpcam.dip.impulse(-0.34);
    };
    p.events.onSlideStep = (pos, vh) => {
      if (this.effects?.dust && pos) {
        this.effects.dust.spawn({
          x: pos.x + rand(-0.22, 0.22),
          y: pos.y + 0.12,
          z: pos.z + rand(-0.22, 0.22),
          vx: -vh.x * 0.25 + rand(-0.6, 0.6),
          vy: rand(0.4, 1.1),
          vz: -vh.z * 0.25 + rand(-0.6, 0.6),
          life: rand(0.35, 0.6),
          size0: 0.22,
          size1: 0.72,
          alpha: 0.34,
          color: [0.58, 0.54, 0.48],
          drag: 3.5,
        });
      }
    };
  }

  // ------------------------------------------------------------------ match
  /**
   * Park the FPS camera at the lobby pedestal when a match or pause screen returns home. Without this the camera
   * stayed at the last match position while the level was hidden for the home lobby, leaving an empty view.
   */
  enterLobbyView() {
    const p = this.player;
    this.clashAi?.deactivate?.();
    if (!p) return;
    this.cinematicOverview?.stop?.();
    p.spawn(new THREE.Vector3(0, 0, 0), 0);
    p.spawnProtect = 0;
    if (this.fpcam?.dip) { this.fpcam.dip.x = 0; this.fpcam.dip.target = 0; }
    if (this.viewmodel?.holder) this.viewmodel.holder.visible = false;
    // Bots from the finished match stay in the scene until the next Match.start removes them; hide their models
    // so they cannot stand inside the home lobby.
    for (const b of this.bots) if (b.model?.root) b.model.root.visible = false;
  }

  startMatch(modeKey, mapKey) {
    // Normalise squad/BR lobby keys (strike-squad, br-*) before they reach the rule table or the wave manager.
    const mode = resolveModeKey(modeKey);
    // Invalidate a pending "match ended" timer: it must not tear down the match we are starting.
    this.matchEndToken = null;
    // Cancel any insertion still running from the previous match. Without this the skydive state
    // survives the boundary: `spawnPlayer()` then sees `airdrop.active === true` and skips
    // `startDrop()`, while the update loop keeps writing the player's transform to the flying
    // C-130 (Game.js suppresses the ground controller while `ad.phase === 'aircraft'`). The player
    // ends up riding an aircraft at 200 m in a mode that never asked for one and cannot move.
    this.airdrop?.cancel?.();
    this.input.clear();
    // A HUD modal from the previous match (Clash shop, loot drawer, tactical map) must not survive.
    this.hud?.closeLootDrawer?.();
    this.hud?.toggleTacticalMap?.(false);
    this.hud?.setClashShop?.(false);
    if (mapKey) this.selectedMap = mapKey;
    this.level.setMap(this.selectedMap);
    // Ensure rigs are streaming in background without stalling synchronous startup
    if (!this._rigsReady) {
      this._rigsReady = true;
      this.gunModels?.loadRest?.().catch(() => {});
    }
    this.lobby?.show(false);
    this.airdrop?.cancel?.();
    this.lootDrops?.reset();
    this.inventorySystem?.reset();
    this.mapLoot?.populate?.(this.selectedMap);
    this.clashAi?.deactivate?.();
    this.match.start(mode);
    if (this.mode?.clashSquad) {
      this.clashAi?.activate?.();
    }
    // Wave progression belongs to the Warzone (airdrop) map only. Running it in classic modes corrupted them:
    // a 1v1 Duel turned into 1v7 after the first kill, and Dockyard TDM counted friendly bots as "hostiles".
    if (isBattleRoyaleMap(this.selectedMap)) this.spawnManager?.reset();
    else this.spawnManager?.reset();
    if (isBattleRoyaleMap(this.selectedMap)) {
      const mb = this.level.getMapBounds(this.selectedMap);
      this.zoneCircle?.start(new THREE.Vector2(mb.centerX, mb.centerZ), mb.initialRadius || 160);
    } else {
      this.zoneCircle?.stop();
    }
    this.started = true;
    this.paused = false;
    this.hud.show(true);
    this._maybeShowCursorHint();
  }

  /**
   * Maximum number of live actors a mode may spawn. Phones/tablets get a lower BR budget because the
   * 30-51 skinned characters (plus their AI, animation mixers and draw calls) are the single largest
   * CPU/GPU cost in a match. Humans are never cut: the budget only trims bots.
   */
  actorBudget(def, humanCount = 1) {
    if (!def?.battleRoyale) return def?.players ?? 0;
    const info = this.renderer?.gpuInfo;
    if (!info?.mobile) return def.players;
    const cap = info.phone ? 12 : 16;
    return Math.max(humanCount, Math.min(def.players, cap));
  }

  /** Show the "hold ALT for cursor" hint during the first few matches only. */
  _maybeShowCursorHint() {
    // Touch players have no keyboard cursor to summon; the hint only covered the screen.
    if (this.input?.touchActive) return;
    try {
      const count = Number(localStorage.getItem('atomicfrontline.cursorHintCount') || 0);
      if (count >= 3) return;
      localStorage.setItem('atomicfrontline.cursorHintCount', String(count + 1));
    } catch { /* storage unavailable — show the hint anyway */ }
    const label = (this.settings.cursorKey || 'AltLeft').replace(/Left$|Right$/, '').toUpperCase();
    this.hud.showCursorHint(label === 'ALT' ? 'ALT' : label, 5000);
  }

  spawnPlayer(isRedeploy = false) {
    const isBR = !!this.mode?.battleRoyale;
    if (isRedeploy && isBattleRoyaleMap(this.selectedMap)) {
      if (this.match) this.match._brRedeployPending = false;
      const zc = this.zoneCircle;
      const cx = zc?.active ? zc.center.x : 110;
      const cz = zc?.active ? zc.center.y : 0;
      const ang = Math.random() * Math.PI * 2;
      const rad = zc?.active ? Math.min(80, zc.currentRadius * 0.35) : 45;
      const rx = cx + Math.cos(ang) * rad;
      const rz = cz + Math.sin(ang) * rad;
      const gy = this.level.sampleGround?.(rx, rz)?.height ?? 0;
      this.airdrop?.startRedeploy?.(new THREE.Vector3(rx, gy, rz));
      this.hud?.banner('REDEPLOYED', 'FINAL LIFE · ZERO RESPAWNS REMAINING', 3.0, 'enemy');
    } else {
      const deploying = isBattleRoyaleMap(this.selectedMap) && !this.airdrop?.active;
      if (deploying) this.airdrop?.startDrop();
      else {
        const sp = this.match.pickSpawn(this.player);
        this.player.spawn(sp.pos, sp.yaw);
      }
    }
    if (isBR) {
      // Fair Battle Royale drop: start unarmed (Combat Knife only), 0 grenades, 0 armor/meds — loot everything in the map!
      const knife = new Weapon('knife', {}, this.player);
      this._wireWeapon(knife);
      this.inventory = [knife];
      this.grenades = 0;
      this.player.armor = 0;
      if (this.inventorySystem) {
        this.inventorySystem.supplies = { medkit: 0, bandage: 0, armor: 0 };
        this.hud?.updateInventory?.(this.inventorySystem.supplies);
      }
    } else {
      this.buildLoadout();
      for (const w of this.inventory) w.refill();
      this.grenades = 2;
    }
    this.slot = 0;
    this.currentWeapon = this.inventory[0];
    this.player.weapon = this.currentWeapon;
    this.viewmodel.setWeapon(this.currentWeapon);
    this.currentWeapon.equip();
    this.deathInfo = null;
    this.cook = null;
    this.hud.prompt('');
    this.aimRecoil.reset();
    this.fpcam.dip.x = -1.2; // settle-in on deploy
    this.hud.onSpawn?.();
  }

  startCinematicOverview(sectorIdx = 0) {
    this.cinematicOverview?.start(sectorIdx);
  }

  stopCinematicOverview() {
    this.cinematicOverview?.stop();
  }

  equipGunGameWeapon(weaponId) {
    const wdef = WEAPONS[weaponId];
    if (!wdef) return;
    // Weapon's signature is (id, loadout, owner) — see buildLoadout. Passing the Game instance as `id` made
    // computeStats look up WEAPONS[game] (undefined) and throw, aborting Gun Game before the match went live.
    const newW = new Weapon(weaponId, {}, this.player);
    this._wireWeapon(newW);
    this.inventory[0] = newW;
    this.slot = 0; // currentWeapon is inventory[0]; keep the slot keys / wheel in sync
    this.currentWeapon = newW;
    this.player.weapon = newW;
    this.viewmodel.setWeapon(newW);
    newW.equip();
  }

  addBot(team) {
    const bot = new Bot(this, team, this.settings.botDifficulty);
    bot.model = this.charTemplate.instance(team);
    this.renderer.scene.add(bot.model.root);
    // Patch new bot materials for indoor lighting.
    bot.model.root.traverse((o) => { if (o.isMesh) for (const m of Array.isArray(o.material) ? o.material : [o.material]) this.materials.applyIndoor(m); });
    this.bots.push(bot);
    this.actors.push(bot);
    return bot;
  }

  spawnBot(bot) {
    const sp = this.match.pickSpawn(bot);
    const p = this.nav.closest(sp.pos) ?? sp.pos;
    if (!bot.agent) bot.agent = this.nav.addAgent(p);
    bot.spawn(p, sp.yaw);
    bot.model.attachWeapon(bot);
  }

  alertBots(source, radius) {
    const pos = source.position;
    for (const b of this.bots) {
      if (b === source || !b.alive) continue;
      if (b.position.distanceTo(pos) < radius) b.hear(source, pos);
    }
  }

  // ------------------------------------------------------------------ combat hooks
  onBulletImpact(point, normal, surface, dir, bullet, exit = false) {
    this.effects.impact(point, normal, surface, dir);
    const d = point.distanceTo(this.player.position);
    if (d < 40 && !exit) {
      const key = 'imp_' + (surface === 'plaster' || surface === 'brick' ? 'concrete' : surface === 'fabric' ? 'dirt' : surface);
      if (this.audio.has(key)) this.audio.play(key, { pos: point, volume: 0.45, ref: 2, rolloff: 1.5 });
      else this.audio.impact(point, surface);
    }
  }

  onActorHit(actor, dmg, attacker, info) {
    if (!actor.alive) return;
    if (this.mode.teams && attacker && actor !== attacker && attacker.team === actor.team && !this.mode.friendlyFire) return;
    const dealt = actor.takeDamage(dmg, attacker, info);
    if (attacker === this.player && dealt > 0 && actor !== this.player) {
      const kill = !actor.alive;
      const ms = this.matchStats;
      // One confirm per frame (shotgun pellets would otherwise machine-gun the hit sound).
      const sameFrame = this._lastHitFrame === this.frame;
      this._lastHitFrame = this.frame;
      if (!sameFrame && info.type !== 'grenade' && info.type !== 'melee') ms.hits++;
      if (info.headshot) ms.headshots += sameFrame ? 0 : 1;
      ms.damage += dealt;
      this.hud.hitmarker(kill ? 'kill' : info.headshot ? 'head' : 'hit');
      if (kill) {
        this.audio.ui(info.headshot ? 'headkill' : 'kill');
        // Kill punch: tiny upward camera nudge + shake, enough to feel it without losing aim.
        this.fpcam.addKick(-0.006, 0, (Math.random() - 0.5) * 0.012);
        this.fpcam.addTrauma(0.07);
      } else if (!sameFrame) this.audio.ui(info.headshot ? 'headshot' : 'hit');
    }
    if (this.audio.has('imp_flesh') && info.point && info.point.distanceTo(this.player.position) < 30) this.audio.play('imp_flesh', { pos: info.point, volume: 0.35 });
    // Age-appropriate hit feedback: no blood decals. Surface dust and the HUD hit marker carry the read.
  }

  /** Clear a HUD prompt after a delay. Centralises the "show a message, auto-clear it" pattern so every
   *  caller uses the same guarded call instead of repeating `setTimeout(() => hud.prompt(''), N)`. */
  clearPrompt(delay = 1500) {
    setTimeout(() => this.hud?.prompt(''), delay);
  }

  onPlayerDamaged(amount, attacker, info) {
    this.renderer.setDamage(Math.min(1, amount / 40));
    this.fpcam.addTrauma(Math.min(0.35, amount / 100));
    // Flinch: pushes view away from the hit direction a little (aim punch).
    this.fpcam.addKick(rand(0.01, 0.03), rand(-0.02, 0.02), rand(-0.03, 0.03));
    const src = info.origin || attacker?.position;
    if (src && attacker !== this.player) this.hud.damageFrom(src, amount);
    this.audio.ui('hurt');
  }

  onSuppressed(amt) {
    this.fpcam.addTrauma(0.05 * amt);
    this.renderer.setDamage(0.05 * amt);
  }

  onWhiz(amt, side = 0) {
    if (this.settings?.fxNearMiss === false) return;
    this.hud.whiz(side, amt);
  }

  onActorKilled(victim, killer, info) {
    this.match.onKill(victim, killer, info);
    if (victim !== this.player && this.match.state === 'live') this.lootDrops?.drop(victim.position, victim);
    if (victim === this.player) {
      if (this.vehicles?.activeVehicle) {
        this.vehicles.activeVehicle.exit();
        this.vehicles.activeVehicle = null;
      }
      this.deathInfo = {
        killer, weapon: info.weapon ? (WEAPONS[info.weapon]?.name ?? info.weapon) : info.type === 'grenade' ? 'Frag Grenade' : info.type === 'fall' ? 'Fall damage' : 'Melee',
        headshot: info.headshot, distance: info.distance ?? (killer ? killer.position.distanceTo(victim.position) : 0),
        killerHp: killer && killer !== victim ? Math.max(1, Math.ceil(killer.health)) : 0,
      };
      // Quick respawn: deploy allowed after RESPAWN_MIN, automatic at RESPAWN_AUTO.
      this.respawnTimer = Game.RESPAWN_MIN;
      // Dying with a cooked frag drops it.
      if (this.cook != null) {
        this.grenades--;
        this.throwGrenade(victim, victim.position.clone().setY(victim.position.y + 1), null, Math.max(0.05, Game.FUSE - this.cook));
        this.grenadeObjs[this.grenadeObjs.length - 1].vel.set(0, 1, 0);
        this.cook = null;
        this.hud.prompt('');
      }
      this.deathTime = this.time;
      this.player.velocity.set(0, 0, 0);
      this.audio.ui('hurt');
    }
  }

  // ------------------------------------------------------------------ grenades
  throwGrenade(owner, from, to, fuse = 3.2) {
    const dir = to ? to.clone().sub(from) : null;
    let vel;
    if (owner === this.player) {
      const f = new THREE.Vector3(0, 0, -1).applyQuaternion(this.renderer.camera.quaternion);
      vel = f.multiplyScalar(17).add(new THREE.Vector3(0, 3.5, 0)).add(this.player.velocity.clone().multiplyScalar(0.6));
    } else {
      // Ballistic arc to target (45° launch, solve speed).
      const flat = Math.hypot(dir.x, dir.z);
      const g = 9.81, ang = 40 * DEG;
      const v = Math.sqrt((g * flat * flat) / (2 * Math.cos(ang) ** 2 * Math.max(0.5, flat * Math.tan(ang) - dir.y)));
      const h = new THREE.Vector3(dir.x, 0, dir.z).normalize();
      vel = h.multiplyScalar(Math.cos(ang) * Math.min(v, 22)).add(new THREE.Vector3(0, Math.sin(ang) * Math.min(v, 22), 0));
    }
    const mesh = new THREE.Mesh(GRENADE_GEO, GRENADE_MAT);
    mesh.scale.set(1, 1.3, 1);
    mesh.castShadow = true;
    mesh.position.copy(from);
    this.renderer.scene.add(mesh);
    this.grenadeObjs.push({ mesh, vel, owner, fuse, bounces: 0, grounded: false, spin: new THREE.Vector3(rand(-7, 7), rand(-4, 4), rand(-7, 7)) });
    this.audio.click('cloth', owner === this.player ? null : from, 0.8);
    owner.model?.playUpper?.('throw');
  }

  _updateGrenades(dt) {
    const R = GRENADE_R;
    for (let i = this.grenadeObjs.length - 1; i >= 0; i--) {
      const g = this.grenadeObjs[i];
      g.fuse -= dt;
      const pos = g.mesh.position;

      // Gravity. A grenade settled on the ground does not keep accumulating fall speed (that caused rest jitter).
      if (!g.grounded) g.vel.y -= 9.81 * dt;

      // Swept integrate: raycast along the frame's travel so a fast throw cannot tunnel through thin geometry.
      const speed = g.vel.length();
      if (speed > 1e-4) {
        const dir = _gDir.copy(g.vel).divideScalar(speed);
        const travel = speed * dt;
        const hit = this.physics.raycast(pos, dir, travel + R, G.WORLD);
        if (hit) {
          pos.copy(hit.point).addScaledVector(hit.normal, R);
          const vn = g.vel.dot(hit.normal); // negative = into the surface
          if (vn < 0) {
            const nComp = _gN.copy(hit.normal).multiplyScalar(vn);
            const tComp = _gT.copy(g.vel).sub(nComp);
            // Bounce: keep most of the tangential slide, reflect the normal component with restitution.
            g.vel.copy(tComp).multiplyScalar(0.7).addScaledVector(nComp, -0.42);
            // Tumble imparted by the impact slide (decays while airborne).
            g.spin.set(tComp.z, tComp.x * 0.3, -tComp.x).clampLength(0, 12);
            if (g.bounces++ < 5 && -vn > 1.1) this.audio.impact(hit.point, hit.data.surface || 'metal');
          }
        } else {
          pos.addScaledVector(dir, travel);
        }
      }

      // Ground probe: settle and roll on walkable surfaces instead of micro-bouncing / spinning in place forever.
      const down = this.physics.raycast(_gP.copy(pos).addScaledVector(_gUp, 0.02), _gDown, R + 0.14, G.WORLD);
      if (down && down.normal.y > 0.6 && down.distance <= R + 0.08) {
        pos.copy(down.point).addScaledVector(down.normal, R);
        if (g.grounded || g.vel.length() < 1.1) {
          g.grounded = true;
          g.vel.y = 0;
          const hs = Math.hypot(g.vel.x, g.vel.z);
          if (hs > 1e-3) {
            // Rolling friction slows the grenade to a stop.
            const k = Math.max(hs - 3.4 * dt, 0) / hs;
            g.vel.x *= k; g.vel.z *= k;
            // Roll about the axis perpendicular to travel; angle = distance / radius (no spin when stationary).
            _gAxis.set(g.vel.z, 0, -g.vel.x).normalize();
            g.mesh.rotateOnWorldAxis(_gAxis, (hs * dt) / R);
          } else {
            g.vel.x = 0; g.vel.z = 0;
          }
        }
      } else {
        g.grounded = false;
        // Airborne tumble, gradually damping.
        g.mesh.rotation.x += g.spin.x * dt;
        g.mesh.rotation.y += g.spin.y * dt;
        g.mesh.rotation.z += g.spin.z * dt;
        g.spin.multiplyScalar(Math.max(0, 1 - 0.5 * dt));
      }

      if (g.fuse <= 0) {
        this.explode(pos.clone(), g.owner);
        this.renderer.scene.remove(g.mesh);
        this.grenadeObjs.splice(i, 1);
      }
    }
  }

  explode(pos, owner) {
    this.effects.explosion(pos);
    this.audio.explosion(pos);
    const pd = pos.distanceTo(this.player.position);
    const near = clamp(1 - pd / 25, 0, 1);
    this.fpcam.addTrauma(near * 0.9);
    this.fpcam.dip.impulse(-near * 2.5);
    if (this.player.alive) {
      this.audio.concussion(clamp(1 - pd / 14, 0, 1));
      if (pd < 10) this.hud.flash(clamp(1 - pd / 10, 0, 1) * 0.55);
    }
    for (const a of this.actors) {
      if (!a.alive) continue;
      const c = a.center;
      const d = c.distanceTo(pos);
      if (d > 8) continue;
      if (!this.physics.lineOfSight(pos.clone().setY(pos.y + 0.3), c)) continue;
      const dmg = d < 3.5 ? 150 : 150 * (1 - (d - 3.5) / 4.5);
      if (this.mode.teams && owner && a !== owner && a.team === owner.team) continue;
      this.onActorHit(a, Math.round(dmg), owner, { type: 'grenade', point: c, origin: pos.clone(), dir: c.clone().sub(pos).normalize(), weapon: null, distance: owner ? owner.position.distanceTo(a.position) : 0 });
    }
    this.alertBots({ position: pos }, 50);
  }

  // ------------------------------------------------------------------ player weapon
  _ejectShell(big = false, delay = 0) {
    const vm = this.viewmodel;
    if (!vm.rig) return;
    if (this.settings?.fxCasings === false) return;
    const go = () => {
      const p = vm.worldPoint(vm.rig.eject);
      if (!p) return;
      const cam = this.renderer.camera;
      const right = new THREE.Vector3(1, 0, 0).applyQuaternion(cam.quaternion);
      const up = new THREE.Vector3(0, 1, 0).applyQuaternion(cam.quaternion);
      const v = right.multiplyScalar(rand(2.2, 3.4)).addScaledVector(up, rand(1.2, 2.2)).add(this.player.velocity);
      this.effects.shells.spawn(p, v, big);
    };
    if (delay > 0) setTimeout(go, delay * 1000); else go();
  }

  _playerFire(shot) {
    const w = this.currentWeapon, s = w.stats, p = this.player;
    const fx = fxFor(s);
    this.matchStats.shots++;
    const cam = this.renderer.camera;
    const origin = cam.position.clone();
    // Bullets follow the true aim (player yaw/pitch), never the visual layers on the camera (kick spring,
    // shake, head-bob curves): the punch is felt, not a hidden aim offset.
    const cp = Math.cos(p.pitch);
    const fwd = new THREE.Vector3(-Math.sin(p.yaw) * cp, Math.sin(p.pitch), -Math.cos(p.yaw) * cp);
    this.multiplayer?.sendShot(origin, fwd, s.damage[0], s.damage[1], s.range[1], p.team);
    const moveF = Math.hypot(p.velocity.x, p.velocity.z) / 4.6;
    const spread = shot.spread ?? w.currentSpread(moveF, !p.grounded, p.crouching);
    const muzzleW = this.viewmodel.worldPoint(this.viewmodel.rig.muzzle) || origin;
    const tracerEvery = Math.max(1, fx.tracerEvery | 0);
    for (let i = 0; i < shot.pellets; i++) {
      const d = applySpread(fwd, shot.pellets > 1 ? s.pelletSpread * (1 - w.adsT * 0.25) : spread);
      // Every pellet of a shotgun, every round for precision guns, every Nth round for automatics.
      const tracer = shot.pellets > 1 || w.shotIndex % tracerEvery === 0;
      this.ballistics.fire(p, origin, d, s, {
        tracer, pellet: shot.pellets > 1, tracerFrom: muzzleW, fx, friendly: true,
      });
    }
    // True recoil: eased into the aim by AimRecoil (stance/ADS/attachments already applied in Weapon._fire).
    this.aimRecoil.add(shot.pitch, shot.yaw);
    // Visual camera punch on top (springs back; does not move where bullets go). Follows the shot's direction.
    const kickScale = s.kick * (1 - w.adsT * 0.4);
    const side = clamp(shot.yaw / Math.max(1e-4, Math.abs(shot.pitch) + Math.abs(shot.yaw)), -1, 1);
    this.fpcam.addKick(0.04 * kickScale, (side * 0.6 + (Math.random() - 0.5) * 0.6) * 0.012 * kickScale, (Math.random() - 0.5) * 0.04 * kickScale);
    this.fpcam.addTrauma(s.pellets > 1 || s.cls.includes('Sniper') || s.cls.includes('Marksman') ? 0.22 : 0.035);
    this.viewmodel.onFire(shot);
    // Audio: sampled shot (near) with pitch variance; procedural layers for sub-punch & crisp snap.
    const key = s.sample + '_near';
    if (this.audio.has(key)) {
      const sup = s.suppressed;
      this.audio.play(key, { volume: sup ? 0.38 : 1.05, pitch: (s.samplePitch ?? 1) * (sup ? 1.12 : 1), pitchVar: 0.035, reverb: sup ? 0.1 : 0.38 });
      if (sup) this.audio.gunshot({ ...s.sound, volume: 0.55 }, null);
      else this.audio.gunshot({ ...s.sound, volume: 0.58, body: (s.sound?.body ?? 1) * 1.15, mech: 0.75 }, null);
    } else this.audio.gunshot(s.sound, null);
    // World muzzle flash + light (the first-person star is owned by ViewModel.onFire).
    this.effects.muzzleFlash(muzzleW, fwd, s.pellets > 1 ? 1.4 : 1, s.suppressed, fx);
    if (!s.tube && !(s.modes[0] === 'bolt')) this._ejectShell(false, 0.012);
    p.lastFiredTime = this.time;
    this.player.lastFiredTime = this.time;
    this.alertBots(p, s.suppressed ? 18 : 80);
    // Lingering barrel smoke / heat haze after sustained fire.
    this.effects.barrelHeat(muzzleW, fwd, w.shotIndex, fx);
  }

  _meleeHit() {
    const p = this.player, cam = this.renderer.camera;
    // The hit lands 160 ms after the press; the player may have died, paused or left the match in that window.
    if (!p.alive || this.paused || !this.started) return;
    const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(cam.quaternion);
    for (const b of this.bots) {
      if (!b.alive || (this.mode.teams && b.team === p.team)) continue;
      const to = b.center.sub(cam.position);
      const d = to.length();
      if (d > 2.2) continue;
      if (to.normalize().dot(fwd) < 0.7) continue;
      // Backstab if behind the bot.
      const bf = new THREE.Vector3(-Math.sin(b.yaw), 0, -Math.cos(b.yaw));
      const back = bf.dot(new THREE.Vector3(fwd.x, 0, fwd.z).normalize()) > 0.5;
      this.onActorHit(b, back ? 100 : 55, p, { type: 'melee', point: b.center, dir: fwd, weapon: null, distance: d });
      this.audio.play('imp_flesh', { volume: 0.9 });
      this.fpcam.addTrauma(0.15);
      return;
    }
    const hit = this.physics.raycast(cam.position, fwd, 2, G.WORLD);
    if (hit) { this.effects.impact(hit.point, hit.normal, hit.data.surface || 'concrete', fwd); this.audio.impact(hit.point, hit.data.surface); this.fpcam.addTrauma(0.1); }
  }

  switchSlot(i) {
    if (i === this.slot || !this.inventory[i] || !this.player.alive || this.viewmodel.holstering) return;
    this.currentWeapon.cancelReload();
    if (this.currentWeapon.state === 'reload') this.currentWeapon._setState('idle');
    const swap = () => {
      this.slot = i;
      this.currentWeapon = this.inventory[i];
      this.player.weapon = this.currentWeapon;
      this.viewmodel.setWeapon(this.currentWeapon);
      this.currentWeapon.equip();
    };
    // The holster timer pauses during cinematic overview, so swap immediately while it is active.
    if (!this.cinematicOverview?.active) {
      // Holster (lower-out) first, then swap; the new weapon's equip plays the draw.
      this.currentWeapon._setState('equip', 1); // no firing / ADS while lowering
      this.viewmodel.holster(swap);
    } else {
      swap();
    }
  }

  // ------------------------------------------------------------------ main loop
  update(dt) {
    if (!(dt > 0)) dt = 0; // never step backwards (slow first frame / clock skew)
    const inp = this.input, p = this.player, s = this.settings;
    this.time += dt;
    this.frame++;
    const live = !this.paused && this.started;
    this.multiplayer?.update(dt);
    const m = inp.consumeMouse();
    // While the in-match cursor is summoned, camera look and shooting are paused so the player can click
    // HUD elements without the view swinging around or a shot going off.
    const cursorUp = this.virtualCursor?.active === true;

    if (live) {
      // Insertion first: aircraft/descent write velocity + position before the player controller
      // integrates them, so steering takes effect on the same frame and the camera sees fresh state.
      this.airdrop?.update(dt);
      this.match.update(dt);
      const w = this.currentWeapon;
      if (p.alive) {
        // Look with ADS-relative sensitivity (zoom-normalised).
        const zoomK = w.adsT > 0 ? Math.tan((this.renderer.camera.fov * DEG) / 2) / Math.tan((this.fpcam.vfov(s.fov, this.renderer.camera.aspect) * DEG) / 2) : 1;
        const sens = s.sensitivity * (1 + (zoomK * s.adsSensMult - 1) * w.adsT);
        const pitchBefore = p.pitch, yawBefore = p.yaw;
        if (!cursorUp) p.look(m.x, s.invertY ? -m.y : m.y, sens);
        // Player pulling against recoil reduces the part that would settle back by itself.
        this.aimRecoil.look(p.pitch - pitchBefore, p.yaw - yawBefore);

        // Sniper scope sway + hold breath.
        if (w.stats.overlay && w.adsT > 0.8) {
          const holding = inp.is('sprint');
          if (holding && this.breath > 0) this.breath = Math.max(0, this.breath - dt / 5);
          else this.breath = Math.min(1, this.breath + dt / 4);
          const amp = (holding && this.breath > 0 ? 0.08 : 1) * 0.22 * DEG * (w.stats.sway ?? 1) * (p.crouching ? 0.6 : 1);
          p.yaw += Math.cos(this.time * 0.9) * amp * dt * 2.2;
          p.pitch += Math.sin(this.time * 1.7) * amp * dt * 2.2;
        }
        // Movement command. A touch stick is analogue: use its vector directly so diagonals are
        // normalised and the player can walk at partial speed instead of the 8-way digital WASD steps.
        const stick = inp.touchActive ? inp.touchMove : null;
        const cmd = {
          moveX: stick && (stick.x || stick.y) ? stick.x : (inp.is('right') ? 1 : 0) - (inp.is('left') ? 1 : 0),
          moveY: stick && (stick.x || stick.y) ? stick.y : (inp.is('forward') ? 1 : 0) - (inp.is('back') ? 1 : 0),
          sprint: inp.is('sprint') && !(w.stats.overlay && w.adsT > 0.5),
          sprintPressed: inp.justPressed('sprint'),
          crouchPressed: inp.justPressed('crouch'),
          crouchHeld: inp.is('crouch'),
          jumpPressed: inp.justPressed('jump'),
          jumpHeld: inp.is('jump'),
          aim: s.toggleAds ? this._adsToggle : inp.is('aim'),
          walk: inp.down.has('AltLeft'),
          leanLeft: inp.is('leanLeft'),
          leanRight: inp.is('leanRight'),
        };
        const ad = this.airdrop;
        if (cmd.jumpPressed && ad?.active) {
          // The insertion owns the jump: do not also hand it to the ground controller, or the same
          // press fires a ground jump (upward hop + cloth sound) on top of the aircraft exit.
          if (ad.phase === 'aircraft' && !ad.isGroundedAircraft()) {
            ad.jump();
            cmd.jumpPressed = false;
            cmd.jumpHeld = false;
          } else if (ad.phase === 'freefall') {
            ad.deployParachute();
            cmd.jumpPressed = false;
            cmd.jumpHeld = false;
          }
        }
        if (inp.justPressed('interact') && !ad?.active && !this.mapLoot?._promptActive && !this.lootDrops?._nearest) {
          if (this.vehicles?.activeVehicle) this.vehicles.tryToggle(p);
          else if (!ad?.boardRunwayAircraft?.()) this.vehicles?.tryToggle(p);
        }
        if (s.toggleAds && inp.justPressed('aim')) this._adsToggle = !this._adsToggle;
        if (s.holdCrouch && inp.justReleased('crouch') && p.crouching && !p.sliding && p.canStand()) p.crouching = false;
        // Aboard aircraft or vehicle, their fixed-timestep physics owns the player's transform.
        if ((!ad || ad.phase !== 'aircraft') && !this.vehicles?.activeVehicle) {
          p.update(dt, cmd, w);
          p.regen(dt);
        }
        if (!ad?.active) {
          if (inp.justPressed('medkit')) this.inventorySystem?.startUse('medkit');
          if (inp.justPressed('bandage')) this.inventorySystem?.startUse('bandage');
          if (inp.justPressed('armor')) this.inventorySystem?.startUse('armor');
        }
        if (inp.justPressed('map')) this.hud?.toggleTacticalMap?.();
        if (this.mode?.clashSquad && inp.justPressed('clashVoice')) {
          void this.clashAi?.toggleMute?.();
        }
        if (p.health < 35) {
          this._hb = (this._hb ?? 0) - dt;
          if (this._hb <= 0) { this.audio.heartbeat(1 - p.health / 50); this._hb = 0.55 + p.health / 70; }
        }

        // Weapon actions.
        if (inp.justPressed('slot1')) this.switchSlot(0);
        if (inp.justPressed('slot2')) this.switchSlot(1);
        if (m.wheel) this.switchSlot((this.slot + (m.wheel > 0 ? 1 : -1) + this.inventory.length) % this.inventory.length);
        if (inp.justPressed('fireMode')) w.cycleMode();
        if (inp.justPressed('inspect')) w.inspect();
        if (inp.justPressed('laser') && w.stats.beam) { w.laserOn = !w.laserOn; this.audio.play('switch', { volume: 0.4 }); }
        if (inp.justPressed('melee') && w.melee()) setTimeout(() => this._meleeHit(), 160);
        // Frag: press pulls the pin, holding cooks it, release throws (fuse keeps counting).
        if (inp.justPressed('grenade') && this.grenades > 0 && w.state !== 'melee' && this.cook == null) {
          this.cook = 0;
          this.audio.play('switch', { volume: 0.45, pitch: 1.4 });
        }
        if (this.cook != null) {
          this.cook += dt;
          const left = Game.FUSE - this.cook;
          if (!inp.is('grenade') || left <= 0.05) {
            this.grenades--;
            this.throwGrenade(p, this.renderer.camera.position.clone().add(new THREE.Vector3(0, -0.1, 0)), null, Math.max(0.05, left));
            this.cook = null;
            this.hud.prompt('');
          } else if (this.cook > 0.18) {
            this.hud.prompt(`<span class="cook ${left < 1.2 ? 'hot' : ''}"><i style="--p:${((left / Game.FUSE) * 100).toFixed(0)}%"></i>COOKING ${left.toFixed(1)}s</span>`);
          }
        }
        if (inp.down.has('Mouse1') && inp.pressed.has('Mouse1') && w.stats.variable) w.toggleZoom();
        const deploying = !!this.airdrop?.active;
        const winput = {
          // Block fire AND aim while holstering: the old weapon is put in the cancellable 'equip' state, so holding
          // fire/aim would otherwise flip it back to idle and shoot / ADS from a gun that is being lowered.
          // The virtual cursor also blocks both, so clicking a HUD button never fires the weapon.
          // Weapons stay holstered for the whole insertion; they come back automatically on landing.
          fire: !deploying && !cursorUp && !this.match.clashBuying && inp.is('fire'), firePressed: !deploying && !cursorUp && !this.match.clashBuying && inp.justPressed('fire'),
          aim: !deploying && !cursorUp && cmd.aim && !p.mantle && !this.viewmodel.holstering,
          sprinting: p.sprinting || !!p.mantle, reloadPressed: !deploying && inp.justPressed('reload'), mantling: !!p.mantle,
          canFire: !deploying && !p.mantle && p.spawnProtect <= 1.3 && !this.viewmodel.holstering,
          crouched: p.crouching && !p.sliding, moveF: Math.hypot(p.velocity.x, p.velocity.z) / 4.6, airborne: !p.grounded,
        };
        if (winput.firePressed && p.spawnProtect > 0) p.spawnProtect = 0; // firing cancels spawn protection
        if (w.stats.meleeOnly && winput.firePressed && winput.canFire && w.melee()) {
          setTimeout(() => this._meleeHit(), 140);
        }
        const shots = w.update(dt, winput);
        for (const shot of shots) this._playerFire(shot);
        // Recoil: ease kicks into the aim; after the string ends only part of the climb settles back.
        const rec = this.aimRecoil.update(dt, w);
        p.pitch = clamp(p.pitch + rec.dp, -89 * DEG, 89 * DEG);
        p.yaw += rec.dy;
        // Inactive weapon still ticks (for equip timers).
        this.currentSpread = w.currentSpread(Math.hypot(p.velocity.x, p.velocity.z) / 4.6, !p.grounded, p.crouching);
      } else {
        this.respawnTimer -= dt;
        const canBrRedeploy = !!(this.mode.battleRoyale && this.match?._brRedeployPending);
        if ((!this.mode.battleRoyale || canBrRedeploy) && !this.mode.clashSquad && this.respawnTimer <= 0 && (inp.justPressed('jump') || inp.justPressed('fire') || this.respawnTimer < -(Game.RESPAWN_AUTO - Game.RESPAWN_MIN))) {
          this.spawnPlayer(canBrRedeploy);
        }
        // Death cam: look at killer.
        if (this.deathInfo?.killer && this.deathInfo.killer.alive) {
          const k = this.deathInfo.killer.head;
          const d = k.sub(this.renderer.camera.position);
          const ty = Math.atan2(-d.x, -d.z), tp = Math.atan2(d.y, Math.hypot(d.x, d.z));
          // atan2(sin, cos) wraps to the short arc [-PI, PI] for ANY yaw. The old `(d + 3PI) % 2PI - PI` trick
          // breaks once yaw grows past ~2PI (look/recoil never wrap it): JS % keeps the sign, so the death cam
          // swung the long way around toward the killer.
          const dyaw = Math.atan2(Math.sin(ty - p.yaw), Math.cos(ty - p.yaw));
          p.yaw += dyaw * Math.min(1, dt * 3);
          p.pitch += (tp - p.pitch) * Math.min(1, dt * 3);
        }
        p.eyeHeight.target = 0.35; p.eyeHeight.update(dt);
      }
      if (inp.justPressed('scoreboard')) this.hud.scoreboard(true);
      if (inp.justReleased('scoreboard')) this.hud.scoreboard(false);

      // Bots & world simulation.
      for (const b of this.bots) b.update(dt);
      this.nav.update(dt);
      this.ballistics.update(dt);
      this._updateGrenades(dt);
      this.inventorySystem?.update(dt);
      this.spawnManager?.update(dt);
      this.zoneCircle?.update(dt);
      this.vehicles?.update(dt, inp);
      this.uavTime = Math.max(0, this.uavTime - dt);
    }
    if (this.started && !this.paused) this.physics.step(dt);
    if (this.started) {
      this.mapLoot?.update(dt, this.player, live && inp.justPressed('interact'));
      this.lootDrops?.update(dt, this.player, live && inp.justPressed('interact'));
    }

    // Camera + viewmodel + soldier model.
    if (this.cinematicOverview?.active) {
      this.cinematicOverview.update(dt);
      if (this.viewmodel?.holder) this.viewmodel.holder.visible = false;
    } else {
      const deployView = this.airdrop?.getView?.() || this.vehicles?.getView?.() || null;
      this.fpcam.update(dt, p, this.currentWeapon, deployView);
      this.renderer.camera.updateMatrixWorld();
      this.viewmodel.holder.visible = p.alive && this.started && !deployView;
      this.viewmodel.update(dt, { weapon: this.currentWeapon, player: p, mouse: cursorUp || deployView ? { x: 0, y: 0, wheel: 0 } : m, fpcam: this.fpcam });
    }
    this.audio.updateListener(this.renderer.camera);
    this.effects.update(dt, this.renderer.camera);
    this.lobby?.update(dt);
    this.ambience?.update(dt);
    this.level?.update?.(dt, this.renderer.camera, this.ambience?.wind, this.renderer.features);
    this.pvs?.update();
    this.botOcclusion.update(); // perf: hide fully wall-occluded bots (shadow proxies keep casting)
    this.lightPool?.update(dt);
    if (this.started) this.hud.update(live ? dt : 0); // HUD timers freeze while paused
    // Muffle on low health (visual + audio).
    const lowHealth = p.alive ? clamp(1 - p.health / 80, 0, 1) : 0.6;
    this.audio.setMuffle(live || !this.started ? lowHealth * 0.55 : 0.75, dt);
    // QA harness hook: skip GPU work on frames that are only advancing the simulation.
    this.adaptive?.update(live);
    if (!window.__qaSkipRender) this.renderer.render(dt, lowHealth);
    inp.endFrame();
  }
}
