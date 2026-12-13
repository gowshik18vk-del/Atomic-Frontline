import * as THREE from 'three';
import { WEAPONS } from './weapons/WeaponDefs.js';
import { Weapon } from './weapons/Weapon.js';
import { isBattleRoyaleMap } from '../config/lobby.js';

export const GUNGAME_TIERS = ['m4', 'ak', 'scar', 'mp5', 'm870', 'vss', 'm24', 'p226'];

export const MODES = {
  duel: { key: 'duel', name: '1 VS 1 DUEL', teams: true, scoreLimit: 10, time: 300, teamSize: 1 },
  tdm: { key: 'tdm', name: 'TEAM DEATHMATCH', teams: true, scoreLimit: 50, time: 600, teamSize: 6 },
  ffa: { key: 'ffa', name: 'FREE FOR ALL', teams: false, scoreLimit: 25, time: 600, players: 8 },
  gungame: { key: 'gungame', name: 'GUN GAME · ARMS RACE', teams: false, scoreLimit: GUNGAME_TIERS.length, time: 600, players: 8 },
  'br-solo': { key: 'br-solo', name: 'BATTLE ROYALE · SOLO', teams: true, battleRoyale: true, teamSize: 1, players: 51, scoreLimit: 0, time: 0 },
  'br-duo': { key: 'br-duo', name: 'BATTLE ROYALE · DUO', teams: true, battleRoyale: true, teamSize: 2, players: 51, scoreLimit: 0, time: 0 },
  'br-squad': { key: 'br-squad', name: 'BATTLE ROYALE · SQUAD', teams: true, battleRoyale: true, teamSize: 4, players: 51, scoreLimit: 0, time: 0 },
  'strike-squad': { key: 'strike-squad', name: 'CLASH SQUAD · 4V4', teams: true, clashSquad: true, teamSize: 4, scoreLimit: 4, rounds: 7, wins: 4, buyPhaseSeconds: 18, startingCoins: 500, time: 600 },
};

/**
 * Squad-lobby / Battle Royale keys advertised by `config/lobby.js` do not have their own round or buy-phase
 * rules yet. Map them onto the closest core rule set so deploying never dereferences an undefined mode and
 * leaves the player paused with no spawn (the "cannot move in Clash Squad" crash).
 *
 * The multiplayer relay (server/multiplayer.js) advertises exactly two party modes: `br` and `strike`.
 * Both must resolve to a real rule set, otherwise every party match silently degrades to a local TDM.
 */
const MODE_ALIASES = {
  br: 'br-solo',
  'br-party': 'br-solo',
  strike: 'strike-squad',
  'clash-squad': 'strike-squad',
};

export function resolveModeKey(key) {
  return MODES[key] ? key : (MODE_ALIASES[key] ?? 'tdm');
}

/** Match flow: team setup, spawns (CoD-style scoring), scoring, medals, streaks, end of match. */
export class Match {
  constructor(game) {
    this.game = game;
    this.state = 'idle';
    this.lastKillTimes = new Map();
    this.combat = []; // recent kill sites { pos, t } — spawn selection keeps away from live fights
    this.streak = 0;
    this.clashPhase = 'idle';
    this.clashTimer = 0;
    this.clashRound = 0;
    this.clashCoins = 0;
    this.brRespawnsLeft = 0;
    this._brRedeployPending = false;
  }

  start(key) {
    // Never let an unrecognised lobby/multiplayer key abort the deploy: the caller may already have closed the
    // menu and requested pointer lock, so a throw here leaves the player paused with no spawn.
    key = resolveModeKey(key);
    const g = this.game, def = MODES[key];
    const mode = g.mode;
    // `g.mode` is a long-lived object and `Object.assign` MERGES, so any flag the next mode does not
    // define (battleRoyale, clashSquad, players, rounds, …) would survive from the previous match and
    // make the game run the wrong rule set (e.g. TDM after a Battle Royale ends on "last team alive"
    // instead of the kill limit, and never counts a kill). Reset every mode-owned flag first.
    Object.assign(mode, {
      battleRoyale: false,
      clashSquad: false,
      round: 0,
      players: 0,
      rounds: 0,
      wins: 0,
      buyPhaseSeconds: 0,
      startingCoins: 0,
      ...def,
      key,
      name: def.name,
      teams: def.teams,
      scoreLimit: def.scoreLimit,
      timeLeft: def.time,
      score: [0, 0],
      friendlyFire: false,
    });
    // Clear old bots.
    for (const b of g.bots) { g.renderer.scene.remove(b.model.root); if (b.spareModel) { g.renderer.scene.remove(b.spareModel.root); b.spareModel.weaponObj?.parent?.remove(b.spareModel.weaponObj); } b.model.weaponObj?.parent?.remove(b.model.weaponObj); if (b.agent) g.nav.removeAgent(b.agent); }
    g.bots.length = 0;
    g.actors.length = 0;
    g.actors.push(g.player);
    g.customRoomSettings = g.multiplayer?.activeCustomSettings || null;
    if (g.customRoomSettings?.hp) {
      g.player.maxHealth = g.customRoomSettings.hp;
      g.player.health = g.customRoomSettings.hp;
    } else {
      g.player.maxHealth = 200;
    }
    g.player.team = def.battleRoyale ? 0 : (g.multiplayer?.room ? (g.multiplayer.team ?? 0) : 0);
    g.player.stats = { kills: 0, deaths: 0, assists: 0, score: 0 };
    g.matchRuby = 0;
    this.brRespawnsLeft = def.battleRoyale ? 1 : 0;
    this._brRedeployPending = false;
    this.syncRemoteActors();
    g.hud.setBRStats?.(def.battleRoyale ? def.players : null, 0);
    // Recompute skin perks after matchmaking status is known; powers are offline-only.
    for (const weapon of g.inventory || []) weapon.setLoadout(weapon.loadout);
    const count = g.settings.botCount;
    const online = !!g.multiplayer?.room && (g.multiplayer.remote.size > 0 || (g.multiplayer.playerCount ?? 1) > 1);
    const hasHumanEnemies = !!online && [...g.multiplayer.remote.values()].some((r) => r.team !== g.player.team);
    const onlineAllies = online ? [...g.multiplayer.remote.values()].filter((r) => r.team === g.player.team).length : 0;
    if (def.key === 'duel') {
      // 1 vs 1 Duel: spawn a rival bot unless a live human opponent is on the other team
      if (!hasHumanEnemies) {
        const rival = g.addBot(g.player.team === 0 ? 1 : 0);
        if (rival) rival.name = g.lobby?.squadmateName || 'RIVAL OPERATOR';
      }
    } else if (def.battleRoyale) {
      // Battle Royale (Solo OR Co-op Squad vs Bots): always drop rival BR NPCs from the C-130!
      // Phones/tablets get a smaller actor budget (Game.actorBudget); humans are never trimmed.
      const humanRemote = online ? g.multiplayer.remote.size : 0;
      const totalPlayers = g.actorBudget(def, 1 + humanRemote);
      mode.players = totalPlayers;
      const teamSize = Math.max(def.teamSize, 1 + onlineAllies);
      const assignments = [];
      if (teamSize === 1) {
        for (let i = 1; i < totalPlayers; i++) assignments.push(i);
      } else {
        let team = 0, inTeam = 1 + onlineAllies;
        if (inTeam >= teamSize) { team = 1; inTeam = 0; }
        while (assignments.length < Math.max(2, totalPlayers - (1 + onlineAllies))) {
          assignments.push(team);
          inTeam++;
          if (inTeam >= teamSize) { team++; inTeam = 0; }
        }
      }
      for (const botTeam of assignments) g.addBot(botTeam);
      g.hud.setBRStats?.(g.actors.length, 0);
    } else if (def.clashSquad && !hasHumanEnemies) {
      const roster = g.clashAi?.getTeammates?.() || [];
      const needAllies = !online ? 4 : Math.max(0, 4 - onlineAllies);
      const reservedNames = new Set(roster.map((t) => t.name.toLowerCase()));
      for (let i = 0; i < needAllies; i++) {
        const ally = g.addBot(0);
        const tm = roster[i];
        if (ally && tm) {
          ally.teammateId = tm.id;
          ally.name = tm.name;
        }
      }
      for (let i = 0; i < 4; i++) {
        const enemy = g.addBot(1);
        if (enemy && reservedNames.has(enemy.name?.toLowerCase())) {
          enemy.name = `Hostile-${i + 1}`;
        }
      }
    } else if (def.teams && !hasHumanEnemies) {
      const per = Math.max(1, Math.min(8, count));
      const needAllies = Math.max(0, per - 1 - onlineAllies);
      for (let i = 0; i < needAllies; i++) g.addBot(0);
      for (let i = 0; i < per; i++) g.addBot(1);
    } else if (!def.teams && !online) {
      for (let i = 0; i < Math.max(1, count + 1); i++) g.addBot(10 + i); // unique teams
    }
    if (def.battleRoyale) {
      // Battle Royale: ALL operators (player + squadmates + bots) start unarmed aboard the C-130 flight!
      g.spawnPlayer();
      g.airdrop?.prepareBotDrops?.(g.bots);
    } else {
      for (const b of g.bots) g.spawnBot(b);
      g.spawnPlayer();
    }
    if (def.key === 'gungame') g.equipGunGameWeapon?.(GUNGAME_TIERS[0]);
    this.state = 'live';
    if (def.clashSquad) {
      this.clashRound = 1;
      // The HUD reads the round from `mode.round`; without this it always displayed "ROUND 1".
      mode.round = this.clashRound;
      this.clashCoins = def.startingCoins;
      this.clashPhase = 'buy';
      this.clashTimer = def.buyPhaseSeconds;
    } else {
      this.clashPhase = 'idle';
      // A Clash shop left open from the previous match must not appear over TDM/BR.
      g.hud.setClashShop?.(false);
    }
    this.streak = 0;
    this.firstBlood = false;
    this._warned = false;
    this._multi = 0;
    this.revengeTarget = null;
    this.lastKillTimes.clear();
    this.combat.length = 0;
    for (const a of g.actors) a._streak = 0;
    g.matchStats = g.constructor.freshStats();
    g.uavTime = 0;
    g.hud.reset?.();
    g.hud.banner(def.name, def.battleRoyale ? `${g.actors.length} OPERATORS · C-130 AIRDROP · LOOT WEAPONS IN MAP` : def.clashSquad ? '4V4 · ROUND 1 · BUY PHASE' : def.teams ? `${g.bots.filter((b) => b.team === 1).length}v${g.bots.filter((b) => b.team === 1).length} · FIRST TO ${def.scoreLimit} KILLS` : `FIRST TO ${def.scoreLimit} KILLS · EVERY OPERATOR FOR THEMSELVES`, 3.5);
    if (def.clashSquad) g.hud.setClashShop?.(true, this.clashCoins, this.clashTimer, this.clashRound, mode.score);
  }

  syncRemoteActors() {
    const g = this.game;
    if (!g.actors) return;
    for (let i = g.actors.length - 1; i >= 0; i--) {
      if (g.actors[i]?.isRemote) g.actors.splice(i, 1);
    }
    if (!g.multiplayer?.remote) return;
    for (const r of g.multiplayer.remote.values()) {
      r.proxy.team = r.team;
      g.actors.push(r.proxy);
    }
  }

  update(dt) {
    if (this.state !== 'live') return;
    const g = this.game, mode = g.mode;
    if (mode.battleRoyale) {
      const alive = g.actors.filter((actor) => actor.alive);
      const teamsAlive = new Set(alive.map((actor) => actor.team));
      if (this._brRedeployPending) teamsAlive.add(g.player.team);
      g.hud.setBRStats?.(alive.length, g.actors.length - alive.length);
      if (!this._brRedeployPending && teamsAlive.size <= 1) this.end(teamsAlive.has(g.player.team) ? 'VICTORY' : 'DEFEAT');
      return;
    }
    if (mode.clashSquad) {
      this.clashTimer -= dt;
      if (this.clashPhase === 'buy') {
        g.hud.setClashShop?.(true, this.clashCoins, this.clashTimer, this.clashRound, mode.score);
        if (this.clashTimer <= 0) this._startClashFight();
        return;
      }
      if (this.clashPhase === 'break') {
        if (this.clashTimer <= 0) this._beginClashRound();
        return;
      }
      if (this.clashPhase === 'live') {
        if (this.clashTimer <= 0) {
          const friendlies = g.actors.filter((actor) => actor.alive && actor.team === 0).length;
          const enemies = g.actors.filter((actor) => actor.alive && actor.team === 1).length;
          this._endClashRound(friendlies === enemies ? null : friendlies > enemies ? 0 : 1);
        } else this._checkClashRound();
      }
      return;
    }
    mode.timeLeft -= dt;
    // Prune recent kill sites here too: pickSpawn also prunes, but it is never called during a Warzone match after
    // the initial spawn, so without this the combat list grows unbounded for the whole match.
    this.combat = this.combat.filter((c) => g.time - c.t < 10);
    // Bot respawns (continuous in deathmatch; wave-based in Warzone).
    if (!isBattleRoyaleMap(g.selectedMap)) {
      for (const b of g.bots) {
        if (!b.alive) {
          b.respawnTimer = (b.respawnTimer ?? 4) - dt;
          if (b.respawnTimer <= 0) { b.respawnTimer = 4; g.spawnBot(b); }
        }
      }
    }
    if (mode.timeLeft <= 0) this.end();
  }

  /**
   * Score spawn points (CoD/BF-style safety): never in an enemy's line of sight (any range), never next to an
   * enemy, away from fights of the last ~10 s; prefer own base and teammates (TDM), avoid reusing a point.
   */
  pickSpawn(actor) {
    const g = this.game, lvl = g.level, mode = g.mode;
    const mapSpawns = g.selectedMap === 'ashfall' ? lvl.spawns.ashfall : g.selectedMap === 'airdrop' ? lvl.spawns.airdrop : lvl.spawns;
    const own = mode.teams ? mapSpawns[actor.team === 0 ? 0 : 1] : null;
    let list = mode.teams ? own : mapSpawns.ffa;
    // In TDM, allow mid-map spawns near teammates later in the match (flip resistance).
    if (mode.teams) list = list.concat(mapSpawns.ffa);
    this.combat = this.combat.filter((c) => g.time - c.t < 10);
    const eye = new THREE.Vector3();
    let best = null, bestS = -Infinity;
    const enemyBase = mode.teams ? mapSpawns[actor.team === 0 ? 1 : 0] : null;
    for (const sp of list) {
      // TDM: a mid-map point inside/next to the enemy's base strip is never ours.
      if (enemyBase && !own.includes(sp) && enemyBase.some((e) => e.pos.distanceTo(sp.pos) < 14)) continue;
      let s = Math.random() * 4;
      eye.copy(sp.pos).setY(sp.pos.y + 1.6);
      for (const a of g.actors) {
        if (!a.alive || a === actor) continue;
        const d = a.position.distanceTo(sp.pos);
        const enemy = !mode.teams || a.team !== actor.team;
        if (enemy) {
          if (d < 12) s -= 120;
          else if (d < 25) s -= 25;
          s += Math.min(d, 50) * 0.5;
          if (d < 110 && g.physics.lineOfSight(eye, a.head)) s -= d < 60 ? 160 : 90;
        } else if (mode.teams && d < 25) s += 8;
      }
      for (const c of this.combat) {
        const d = c.pos.distanceTo(sp.pos);
        if (d < 22) s -= 45 * (1 - (g.time - c.t) / 10) * (1 - d / 22);
      }
      if (own && own.includes(sp)) s += 25;
      if (sp.lastUsed && g.time - sp.lastUsed < 5) s -= 30;
      if (s > bestS) { bestS = s; best = sp; }
    }
    best.lastUsed = g.time;
    actor.spawnTime = g.time;
    // Small jitter so stacked spawns don't overlap.
    const pos = best.pos.clone().add(new THREE.Vector3((Math.random() - 0.5) * 1.5, 0.05, (Math.random() - 0.5) * 1.5));
    return { pos, yaw: best.yaw };
  }

  onKill(victim, killer, info) {
    const g = this.game, mode = g.mode, hud = g.hud;
    victim.stats.deaths++;
    const weaponName = info.weapon ? (WEAPONS[info.weapon]?.name ?? info.weapon) : info.type === 'grenade' ? 'FRAG' : info.type === 'melee' ? 'MELEE' : info.type === 'fall' ? 'FALL' : '';
    const victimStreak = victim._streak || 0;
    this.combat.push({ pos: victim.position.clone(), t: this.game.time });
    if (killer && killer !== victim && killer.position) this.combat.push({ pos: killer.position.clone(), t: this.game.time });
    victim._streak = 0;
    const isFirstBlood = !this.firstBlood && killer && killer !== victim;
    if (isFirstBlood) this.firstBlood = true;
    if (killer && killer !== victim) {
      killer.stats.kills++;
      killer._streak = (killer._streak || 0) + 1;
      // Score lines (CoD-style tally): base + bonuses.
      const lines = [['ENEMY KILLED', 100]];
      if (info.headshot) lines.push(['HEADSHOT', 25]);
      if ((info.distance ?? 0) > 50) lines.push([`LONGSHOT ${Math.round(info.distance)}M`, 25]);
      if (info.type === 'melee') lines.push(['MELEE', 25]);
      if (victimStreak >= 3) lines.push(['BUZZKILL', 50]);
      if (isFirstBlood) lines.push(['FIRST BLOOD', 50]);
      // Assists.
      if (victim.damageLog) for (const [a, dmg] of victim.damageLog) if (a !== killer && dmg >= 30 && a.stats) { a.stats.assists++; a.stats.score += 25; if (a === g.player) hud.score('ASSIST', 25); }
      if (killer === g.player) {
        if (mode.clashSquad) this.clashCoins += 100;
        if (!g.multiplayer?.room) {
          const ruby = g.progression?.awardKill(!!info.headshot) || 0;
          if (ruby) {
            g.matchRuby = (g.matchRuby || 0) + ruby;
            g.menu?.showRubyToast(ruby);
          }
        }
        this.streak++;
        const ms = g.matchStats;
        ms.bestStreak = Math.max(ms.bestStreak, this.streak);
        const now = g.time;
        const last = this.lastKillTimes.get(killer) ?? -99;
        this.lastKillTimes.set(killer, now);
        this._multi = now - last < 4 ? (this._multi || 1) + 1 : 1;
        const medals = [];
        if (this._multi === 2) { lines.push(['DOUBLE KILL', 50]); medals.push('double'); }
        if (this._multi === 3) { lines.push(['TRIPLE KILL', 75]); medals.push('triple'); }
        if (this._multi >= 4) { lines.push(['MULTI KILL', 100]); medals.push('multi'); }
        if (info.headshot) medals.push('headshot');
        if ((info.distance ?? 0) > 50) medals.push('longshot');
        if (info.type === 'melee') medals.push('melee');
        if (info.type === 'grenade') medals.push('frag');
        if (victimStreak >= 3) medals.push('buzzkill');
        if (isFirstBlood) medals.push('firstblood');
        if (this.revengeTarget === victim) { lines.push(['REVENGE', 25]); medals.push('revenge'); this.revengeTarget = null; }
        if (this.streak === 3) medals.push('streak3');
        if (this.streak === 5) medals.push('streak5');
        if (this.streak === 10) medals.push('streak10');
        const pts = lines.reduce((t, l) => t + l[1], 0);
        killer.stats.score += pts;
        for (const [txt, p] of lines) hud.score(txt, p);
        for (const m of medals) { hud.medal(m); ms.medals[m] = (ms.medals[m] || 0) + 1; }
        hud.killConfirm(victim, info.headshot);
        hud.streak(this.streak);
        if (this.streak === 4) {
          g.uavTime = 30;
          g.audio.ui('streak');
          hud.banner('UAV ONLINE', 'ENEMY POSITIONS REVEALED · 30s', 2.4, 'ally');
        }
        if (mode.key === 'gungame') {
          const nextTier = Math.min(killer.stats.kills, GUNGAME_TIERS.length - 1);
          const nextW = GUNGAME_TIERS[nextTier];
          if (nextW) {
            g.equipGunGameWeapon?.(nextW);
            hud.banner(`TIER ${nextTier + 1} / ${GUNGAME_TIERS.length}`, `UNLOCKED ${WEAPONS[nextW]?.name || nextW.toUpperCase()}`, 2.5, 'ally');
            g.audio.ui('streak');
          }
        }
      } else {
        killer.stats.score += lines.reduce((t, l) => t + l[1], 0);
      }
    if (mode.teams && !mode.battleRoyale && !mode.clashSquad) mode.score[killer.team === 0 ? 0 : 1]++;
    } else {
      // Suicide / environment.
      victim.stats.score = Math.max(0, victim.stats.score - 50);
    }
    if (victim === g.player) { this.streak = 0; hud.streak(0); this.revengeTarget = killer && killer !== victim ? killer : null; }
    hud.killfeed(killer && killer !== victim ? killer : null, victim, weaponName, info.headshot, killer === g.player || victim === g.player, info.type);
    if (mode.clashSquad) {
      g.clashAi?.onKill?.(victim, killer, info);
      g.clashAi?.ui?.renderState?.(g.clashAi.getSnapshot());
      this._checkClashRound();
      g.hud.setClashShop?.(this.clashPhase === 'buy', this.clashCoins, this.clashTimer, this.clashRound, mode.score);
      return;
    }
    // Score-limit warnings + victory check.
    const lim = mode.scoreLimit;
    if (mode.teams) {
      const mine = mode.score[g.player.team === 0 ? 0 : 1], theirs = mode.score[g.player.team === 0 ? 1 : 0];
      if (!this._warned && Math.max(mine, theirs) === lim - 5) { this._warned = true; hud.banner(mine > theirs ? 'WINNING' : 'LOSING', `${lim - Math.max(mine, theirs)} KILLS REMAIN`, 2, mine > theirs ? 'ally' : 'enemy'); }
    }
    if (mode.battleRoyale) {
      if (victim === g.player) {
        if (this.brRespawnsLeft > 0) {
          this.brRespawnsLeft = 0;
          this._brRedeployPending = true;
          g.hud.banner('SECOND CHANCE', 'ONE-TIME REDEPLOY AUTHORIZED · FINAL LIFE INBOUND', 3.0, 'ally');
          return;
        }
        // Final death (after spending the 1 BR respawn): no further respawn, conclude & return to lobby.
        this._brRedeployPending = false;
        g.hud.setBRStats?.(g.actors.filter((actor) => actor.alive).length, g.actors.filter((actor) => !actor.alive).length);
        this.end('DEFEAT');
        return;
      }
      const teamsAlive = new Set(g.actors.filter((actor) => actor.alive).map((actor) => actor.team));
      if (this._brRedeployPending) teamsAlive.add(g.player.team);
      g.hud.setBRStats?.(g.actors.filter((actor) => actor.alive).length, g.actors.filter((actor) => !actor.alive).length);
      if (!this._brRedeployPending && teamsAlive.size <= 1) this.end(teamsAlive.has(g.player.team) ? 'VICTORY' : 'DEFEAT');
    } else if (mode.teams && (mode.score[0] >= lim || mode.score[1] >= lim)) this.end();
    if (!mode.teams && killer && killer.stats.kills >= lim) this.end();
  }

  end(forcedResult = null) {
    if (this.state !== 'live') return;
    this.state = 'ended';
    const g = this.game, mode = g.mode;
    let won;
    if (forcedResult) won = forcedResult;
    else if (mode.battleRoyale) won = g.actors.filter((actor) => actor.alive && actor.team === g.player.team).length ? 'VICTORY' : 'DEFEAT';
    else if (mode.teams) won = mode.score[g.player.team] > mode.score[1 - g.player.team] ? 'VICTORY' : mode.score[0] === mode.score[1] ? 'DRAW' : 'DEFEAT';
    else {
      const top = [...g.actors].sort((a, b) => b.stats.kills - a.stats.kills)[0];
      won = top === g.player ? 'VICTORY' : 'DEFEAT';
    }
    g.onMatchEnd?.({
      won,
      kills: g.player.stats.kills,
      score: g.player.stats.score,
      placement: won === 'VICTORY' ? 1 : null,
      alive: g.actors.filter((actor) => actor.alive).length,
      eliminated: g.actors.filter((actor) => !actor.alive).length,
      autoLobby: !!(mode.battleRoyale && won !== 'VICTORY'),
    });
  }

  buy(item) {
    const g = this.game, mode = g.mode;
    if (!mode.clashSquad || this.clashPhase !== 'buy' || !g.player.alive) return false;
    const prices = { m4: 200, ak: 250, mp5: 200, m870: 220, m24: 300, awm: 400, armor: 250, medkit: 150 };
    const cost = prices[item];
    if (!cost || this.clashCoins < cost) { g.hud.prompt('INSUFFICIENT ROUND CREDITS'); return false; }
    if (item === 'armor' && g.player.armor >= 100) { g.hud.prompt('ARMOR IS ALREADY FULL'); return false; }
    if (item === 'medkit' && g.inventorySystem.get('medkit') >= 4) { g.hud.prompt('MEDKIT CAPACITY REACHED'); return false; }
    this.clashCoins -= cost;
    if (item === 'armor') g.player.armor = Math.min(100, (g.player.armor || 0) + 50);
    else if (item === 'medkit') g.inventorySystem.add('medkit', 1);
    else {
      const weapon = new Weapon(item, WEAPONS[item].defaults || {}, g.player);
      g._wireWeapon(weapon);
      weapon.refill();
      g.inventory[0] = weapon;
      // Buying must always show the gun in the player's hands. Previously it only equipped when the
      // player happened to be on slot 0, so buying from the secondary slot looked like a no-op.
      g.slot = 0;
      g.currentWeapon = weapon;
      g.player.weapon = weapon;
      g.viewmodel.setWeapon(weapon);
      weapon.equip();
    }
    g.hud.setClashShop(true, this.clashCoins, this.clashTimer, this.clashRound, mode.score);
    const label = item === 'armor' ? 'ARMOR +50' : item === 'medkit' ? 'FIELD MEDKIT' : (WEAPONS[item]?.name || item).toUpperCase();
    g.hud.prompt(`PURCHASED · ${label}`, 1400);
    return true;
  }

  get clashBuying() { return this.game.mode.clashSquad && this.clashPhase !== 'live'; }

  startClashFight() {
    if (this.game.mode.clashSquad && this.clashPhase === 'buy') this._startClashFight();
  }

  _startClashFight() {
    this.clashPhase = 'live';
    this.clashTimer = 90;
    this.game.hud.setClashShop?.(false, this.clashCoins, this.clashTimer, this.clashRound, this.game.mode.score);
    this.game.hud.banner(`ROUND ${this.clashRound}`, 'ENGAGE · ELIMINATE THE OPPOSING SQUAD', 2.4, 'enemy');
    this.game.clashAi?.onPhaseChange?.('live', this.clashRound);
  }

  _checkClashRound() {
    if (this.clashPhase !== 'live') return;
    const alive = [0, 1].map((team) => this.game.actors.filter((actor) => actor.alive && actor.team === team).length);
    if (alive[0] === 0 || alive[1] === 0) this._endClashRound(alive[0] === alive[1] ? null : alive[0] > alive[1] ? 0 : 1);
  }

  _endClashRound(winner) {
    if (this.clashPhase !== 'live') return;
    const g = this.game;
    this.clashPhase = 'break';
    this.clashTimer = 3;
    g.clashAi?.onPhaseChange?.('break', this.clashRound);
    if (winner != null) {
      g.mode.score[winner]++;
      this.clashCoins += winner === 0 ? 300 : 200;
      g.hud.banner(winner === 0 ? 'ROUND WON' : 'ROUND LOST', `${g.mode.score[0]} — ${g.mode.score[1]} · ${this.clashCoins} CREDITS`, 2.7, winner === 0 ? 'ally' : 'enemy');
    } else {
      this.clashCoins += 200;
      g.hud.banner('ROUND DRAW', `${g.mode.score[0]} — ${g.mode.score[1]}`, 2.7);
    }
    if (Math.max(...g.mode.score) >= 4) { this.end(); return; }
    g.hud.setClashShop?.(false, this.clashCoins, this.clashTimer, this.clashRound, g.mode.score);
  }

  _beginClashRound() {
    const g = this.game;
    this.clashRound++;
    g.mode.round = this.clashRound;   // keep the HUD round label in sync
    for (const bot of g.bots) g.spawnBot(bot);
    g.player.armor = 0;
    g.spawnPlayer();
    for (const weapon of g.inventory) weapon.refill();
    this.clashPhase = 'buy';
    this.clashTimer = g.mode.buyPhaseSeconds;
    g.hud.setClashShop?.(true, this.clashCoins, this.clashTimer, this.clashRound, g.mode.score);
    g.hud.banner(`ROUND ${this.clashRound}`, 'BUY PHASE · SELECT YOUR WEAPON', 2.2, 'ally');
    g.clashAi?.onRoundStart?.(this.clashRound);
  }
}

function teamSizeLabel(size) { return size === 1 ? 'SOLO' : size === 2 ? 'DUO' : 'SQUAD'; }
