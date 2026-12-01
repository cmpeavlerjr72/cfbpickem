// Pick-sheet card: pick a side against the locked spread. Shows live cover
// state while games run and win/loss/push once final. coverOdds is the slot
// for live market odds (Kalshi) when they're available for a game.

import type { Game, Team } from '../types';
import type { GameResult } from '../results';
import type { CoverOdds, PickSide, PickType, SlateGame, TotalSide } from '../pool/types';
import { formatSpread, formatTotal } from '../pool/types';
import { coverMargin, gradeAts, gradeTotal, totalMargin } from '../pool/scoring';

export type { CoverOdds };

function formatKickoff(iso: string): string {
  return new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

/**
 * Coarse weather emoji from ESPN's conditionId (sourced from AccuWeather's
 * public condition-code index, https://developer.accuweather.com/weather-icons —
 * ESPN passes these through as strings; results.ts already coerces to number).
 * Unknown/missing ids return null — callers fall back to a text-only chip.
 */
export function weatherEmoji(conditionId: number | null): string | null {
  if (conditionId == null) return null;
  const id = conditionId;
  if (id >= 1 && id <= 2) return '☀️';
  if (id >= 3 && id <= 6) return '⛅';
  if (id === 11) return '🌫️';
  if (id >= 7 && id <= 11) return '☁️';
  if (id >= 12 && id <= 14) return '🌧️';
  if (id >= 15 && id <= 17) return '⛈️';
  if (id === 18) return '🌧️';
  if (id >= 19 && id <= 23) return '🌨️';
  if (id >= 24 && id <= 26) return '🧊';
  if (id === 29) return '🌨️';
  if (id === 30) return '🥵';
  if (id === 31) return '🥶';
  if (id === 32) return '💨';
  if (id >= 33 && id <= 34) return '🌙';
  if (id >= 35 && id <= 38) return '☁️';
  if (id >= 39 && id <= 40) return '🌧️';
  if (id >= 41 && id <= 42) return '⛈️';
  if (id >= 43 && id <= 44) return '🌨️';
  return null;
}

/**
 * "SHI Stadium · Piscataway, NJ" — whichever of the three parts ESPN gave us
 * (the venue block is optional in older cached season data, hence the `?.`).
 * Returns null when there is nothing to say, so the row simply doesn't render.
 */
function venueLine(game: Game): string | null {
  const name = game.venue?.name?.trim() || null;
  const city = game.venue?.city?.trim() || null;
  const state = game.venue?.state?.trim() || null;
  const place = city && state ? `${city}, ${state}` : city || state;
  const bits = [name, place].filter(Boolean);
  return bits.length > 0 ? bits.join(' · ') : null;
}

interface WeatherChipContent {
  text: string;
  title?: string;
}

/**
 * Pregame-only weather chip content. Indoor wins over any weather object;
 * missing temp falls back to the displayValue text alone; no usable data
 * (or the game has kicked off) renders nothing.
 */
function buildWeatherChip(result?: GameResult | null): WeatherChipContent | null {
  if (!result || result.state !== 'pre') return null;
  if (result.indoor) return { text: '🏟️ Dome' };
  const weather = result.weather;
  if (!weather) return null;
  if (weather.temp != null) {
    const emoji = weatherEmoji(weather.conditionId);
    const text = emoji ? `${emoji} ${weather.temp}°` : `${weather.temp}°`;
    return weather.text ? { text, title: weather.text } : { text };
  }
  return weather.text ? { text: weather.text } : null;
}

interface AtsTeamRowProps {
  team: Team;
  spread: number;
  showSpread: boolean;
  coveringLabel: string;
  oddsTitle: string;
  picked: boolean;
  locked: boolean;
  score: number | null;
  showScore: boolean;
  covering: boolean | null; // live/final: is this side covering right now?
  final: boolean;
  push: boolean;
  odds: number | null;
  onSelect: () => void;
}

function AtsTeamRow({
  team,
  spread,
  showSpread,
  coveringLabel,
  oddsTitle,
  picked,
  locked,
  score,
  showScore,
  covering,
  final,
  push,
  odds,
  onSelect,
}: AtsTeamRowProps) {
  const selectable = !locked && !!team.id && team.school !== 'TBD';
  const lost = picked && final && !push && covering === false;
  const rowClass = [
    'team-row',
    picked && !lost && !push ? 'picked' : '',
    picked && lost ? 'picked-loss' : '',
    picked && push ? 'picked-push' : '',
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <button type="button" className={rowClass} onClick={onSelect} disabled={!selectable}>
      {team.logo ? (
        <img className="team-logo" src={team.logo} alt="" loading="lazy" />
      ) : (
        <span className="team-logo team-logo-placeholder">{team.school.charAt(0)}</span>
      )}
      <span className="team-name">
        {team.rank != null && <span className="team-rank">#{team.rank}</span>}
        <span className="team-school">{team.school}</span>
        {showSpread && <span className="team-spread">{formatSpread(spread)}</span>}
      </span>
      {odds != null && (
        <span className="cover-odds" title={oddsTitle}>
          {Math.round(odds * 100)}%
        </span>
      )}
      {showScore && score != null && (
        <span className={`score${covering ? ' winner' : ''}`}>{score}</span>
      )}
      {showScore && covering && !final && <span className="covering-tag">{coveringLabel}</span>}
      <span
        className={`pick-indicator${picked ? (lost ? ' loss' : push && final ? ' push' : ' on') : ''}`}
        aria-hidden="true"
      >
        {picked ? (lost ? '✗' : final && push ? '=' : '✓') : ''}
      </span>
    </button>
  );
}

interface AtsGameCardProps {
  game: Game;
  slateGame: SlateGame;
  pickType?: PickType;
  result?: GameResult | null;
  locked: boolean;
  /** Force read-only regardless of `locked` — used by the Scoreboard tab,
   * where `locked` only drives the "Locked" badge, not interactivity. */
  readOnly?: boolean;
  pickedSide: PickSide | null;
  /** Over/under pick, on games the commissioner flagged (`slateGame.pickTotal`). */
  pickedTotal?: TotalSide | null;
  coverOdds?: CoverOdds | null;
  onPick?: (gameId: string, side: PickSide) => void;
  onTotal?: (gameId: string, side: TotalSide) => void;
}

interface OverUnderRowProps {
  gameId: string;
  slateGame: SlateGame;
  result?: GameResult | null;
  picked: TotalSide | null;
  locked: boolean;
  onTotal?: (gameId: string, side: TotalSide) => void;
}

/**
 * The O/U pick under the side pick: "O 51.5 / U 51.5". Locks with the game
 * (same `locked` as the side rows). While the game runs it shows the combined
 * score so far and which way it is trending; once final, the graded result.
 * No line (none stamped, none live) = no buttons; at kickoff that pick is void.
 */
function OverUnderRow({ gameId, slateGame, result, picked, locked, onTotal }: OverUnderRowProps) {
  const total = slateGame.total ?? null;
  const started = !!result && result.state !== 'pre';
  const final = !!result?.completed;
  const margin = result ? totalMargin(total, result) : null;
  const grade = picked ? gradeTotal(picked, slateGame, result) : null;
  const points =
    started && result?.homeScore != null && result?.awayScore != null
      ? result.homeScore + result.awayScore
      : null;
  if (total == null) {
    return (
      <div className="ou-row">
        <span className="ou-label">O/U</span>
        <span className="ou-noline">
          {started ? 'no line · void' : 'no line yet'}
          {picked && !started ? ` · ${picked === 'over' ? 'Over' : 'Under'} picked` : ''}
        </span>
      </div>
    );
  }
  const btn = (side: TotalSide) => {
    const on = picked === side;
    const tone = on
      ? grade === 'loss'
        ? ' loss'
        : grade === 'push'
          ? ' push'
          : ' on'
      : '';
    // Live, unpicked side too: tint the side currently winning, like "covering".
    const trending =
      !on && started && !final && margin != null && margin !== 0 && (side === 'over') === margin > 0;
    const glyph = on && final ? (grade === 'loss' ? ' ✗' : grade === 'push' ? ' =' : grade === 'win' ? ' ✓' : '') : '';
    return (
      <button
        type="button"
        className={`ou-btn${tone}${trending ? ' trending' : ''}`}
        disabled={locked}
        aria-pressed={on}
        onClick={() => onTotal?.(gameId, side)}
      >
        {side === 'over' ? 'O' : 'U'} {formatTotal(total)}
        {glyph}
      </button>
    );
  };
  return (
    <div className="ou-row">
      <span className="ou-label">O/U</span>
      {btn('over')}
      {btn('under')}
      {points != null && (
        <span className="ou-points" title="Combined points">
          {points} pts
        </span>
      )}
    </div>
  );
}

export function AtsGameCard({
  game,
  slateGame,
  pickType = 'ats',
  result,
  locked,
  readOnly = false,
  pickedSide,
  pickedTotal = null,
  coverOdds,
  onPick,
  onTotal,
}: AtsGameCardProps) {
  const { home, away } = game;
  if (!home || !away) return null;
  const interactionLocked = locked || readOnly;
  const started = !!result && result.state !== 'pre';
  const live = !!result && result.state === 'in';
  const final = !!result?.completed;
  const margin = result ? coverMargin(slateGame.homeSpread, result) : null;
  const homeCovering = started && margin != null ? margin > 0 : null;
  const awayCovering = started && margin != null ? margin < 0 : null;
  const push = final && margin === 0;
  const grade = pickedSide ? gradeAts(pickedSide, slateGame, result) : null;
  const ats = pickType === 'ats';
  const coveringLabel = ats ? 'covering' : 'leading';
  const oddsTitle = ats ? 'Market odds to cover' : 'Market odds to win';
  const weatherChip = buildWeatherChip(result);
  const venue = venueLine(game);

  return (
    <div className={`game-card${slateGame.isTiebreaker ? ' tiebreaker-card' : ''}`}>
      <div className="game-meta">
        <span className={`game-time${live ? ' live' : ''}`}>
          {started ? result!.detail ?? 'In progress' : game.timeTbd ? 'TBD' : formatKickoff(game.date)}
        </span>
        {slateGame.isTiebreaker && <span className="tb-badge">GameDay TB</span>}
        {locked && !started && <span className="lock-badge">Locked</span>}
        {final && grade === 'push' && <span className="push-badge">Push</span>}
        {!started && <span className="game-tv">{game.broadcast ?? 'TV TBD'}</span>}
        {weatherChip && (
          <span className="weather-chip" title={weatherChip.title}>
            {weatherChip.text}
          </span>
        )}
      </div>
      <AtsTeamRow
        team={away}
        spread={-slateGame.homeSpread}
        showSpread={ats}
        coveringLabel={coveringLabel}
        oddsTitle={oddsTitle}
        picked={pickedSide === 'away'}
        locked={interactionLocked}
        score={result?.awayScore ?? null}
        showScore={started}
        covering={awayCovering}
        final={final}
        push={push}
        odds={coverOdds?.away ?? null}
        onSelect={() => onPick?.(game.id, 'away')}
      />
      <div className="team-separator">
        <span>{game.neutralSite ? 'vs' : 'at'}</span>
      </div>
      <AtsTeamRow
        team={home}
        spread={slateGame.homeSpread}
        showSpread={ats}
        coveringLabel={coveringLabel}
        oddsTitle={oddsTitle}
        picked={pickedSide === 'home'}
        locked={interactionLocked}
        score={result?.homeScore ?? null}
        showScore={started}
        covering={homeCovering}
        final={final}
        push={push}
        odds={coverOdds?.home ?? null}
        onSelect={() => onPick?.(game.id, 'home')}
      />
      {slateGame.pickTotal && (
        <OverUnderRow
          gameId={game.id}
          slateGame={slateGame}
          result={result}
          picked={pickedTotal}
          locked={interactionLocked}
          onTotal={onTotal}
        />
      )}
      {venue && <div className="game-venue">{venue}</div>}
    </div>
  );
}
