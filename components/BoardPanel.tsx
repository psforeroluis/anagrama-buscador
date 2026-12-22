import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import ScrabbleBoard from './ScrabbleBoard';
import ScreenshotImport from './ScreenshotImport';
import Spinner from './Spinner';
import { BoardMove, BoardState, GameScores, StrategyChoice } from '../types';
import { StrategyPick } from '../services/autoStrategy';
import { DetectedPlay } from '../services/playScore';
import { censusTiles, countTiles, setCell } from '../services/boardLayout';
import { exportMaintenance, extractBoardWords } from '../services/wordCandidates';

interface BoardPanelProps {
    board: BoardState;
    rack: string;
    blanks: number;
    moves: BoardMove[];
    totalMoves: number;
    isLoading: boolean;
    isWorkerReady: boolean;
    loadError: boolean;
    hasSearched: boolean;
    onBoardChange: (b: BoardState) => void;
    /** Tablero leído de una captura. */
    onImportBoard: (b: BoardState) => void;
    /** Vacía el tablero y pone el marcador a 0. */
    onClearGame: () => void;
    onRackChange: (v: string) => void;
    onBlanksChange: (n: number) => void;
    onSolve: () => void;
    onShowToast: (msg: string) => void;
    ranking: StrategyChoice;
    onRankingChange: (r: StrategyChoice) => void;
    /** Con «Auto»: qué estrategia se ha elegido y por qué. */
    autoPick: StrategyPick | null;
    scores: GameScores;
    onScoresChange: (s: GameScores) => void;
    onMoveApplied: (m: BoardMove, nextBoard: BoardState) => void;
    /** Jugada escrita a mano desde tu última jugada: cuenta para el rival. */
    pendingPlay: DetectedPlay | null;
    onClaimPlay: () => void;
    blockedWords: string[];
    onBlockWord: (word: string) => void;
    onUnblockWord: (word: string) => void;
    candidateWords: string[];
    onCollectBoardWords: (words: string[]) => Promise<number>;
    onRemoveCandidate: (word: string) => void;
    onVerifyMaintenance: () => Promise<{ additions: number; removals: number }>;
}

const COLS = 'ABCDEFGHIJKLMNO';

const moveLabel = (m: BoardMove) =>
    m.direction === 'H' ? `${m.row + 1}${COLS[m.col]}` : `${COLS[m.col]}${m.row + 1}`;

/**
 * El tablero se pone al lado del atril y las jugadas solo cuando así sale más
 * grande: el iPad a pantalla completa o un ordenador. En pantalla partida (la
 * mitad o dos tercios del iPad) la ventana es casi cuadrada y gana el tablero
 * arriba con un dock debajo.
 */
const SIDE_MIN = 320;
const SIDE_GAP = 20;
/** Barra de dirección y acciones encima del tablero (h-9 + mb-1.5). */
const BOARD_TOOLBAR = 42;
/** Alto del dock (atril + fila de jugadas) cuando aún no está pintado. */
const DOCK_ESTIMATE = 160;

const BoardPanel: React.FC<BoardPanelProps> = ({
    board, rack, blanks, moves, totalMoves, isLoading, isWorkerReady, loadError,
    hasSearched, onBoardChange, onImportBoard, onClearGame, onRackChange, onBlanksChange, onSolve, onShowToast,
    ranking, onRankingChange, autoPick, scores, onScoresChange, onMoveApplied, pendingPlay, onClaimPlay, blockedWords, onBlockWord, onUnblockWord,
    candidateWords, onCollectBoardWords, onRemoveCandidate, onVerifyMaintenance,
}) => {
    const [selected, setSelected] = useState<BoardMove | null>(null);
    const [importing, setImporting] = useState(false);
    const [showBlocked, setShowBlocked] = useState(false);
    const [blockDraft, setBlockDraft] = useState('');
    const [showMaintenance, setShowMaintenance] = useState(false);
    const [checkingWords, setCheckingWords] = useState(false);
    const [verifyingMaintenance, setVerifyingMaintenance] = useState(false);

    const [wide, setWide] = useState(() => window.innerWidth >= 900 && window.innerWidth / window.innerHeight >= 1.2);
    const rootRef = useRef<HTMLDivElement | null>(null);
    const dockRef = useRef<HTMLDivElement | null>(null);
    const stripRef = useRef<HTMLOListElement | null>(null);
    const [boardSize, setBoardSize] = useState<number | null>(null);

    // El tablero se dimensiona para caber entero en la ventana junto al atril:
    // así se juega sin desplazarse, también con la ventana partida.
    useLayoutEffect(() => {
        const root = rootRef.current;
        if (!root) return;
        let last = { w: -1, h: -1, top: -1, dock: -1 };
        let observedDock: HTMLElement | null = null;
        const measure = () => {
            // El dock aparece y desaparece al cambiar de disposición: se vigila el que haya.
            if (dockRef.current && dockRef.current !== observedDock) {
                observedDock = dockRef.current;
                ro.observe(observedDock);
            }
            const w = root.clientWidth;
            if (w === 0) return; // pestaña oculta
            const h = window.innerHeight;
            const top = Math.round(root.getBoundingClientRect().top + window.scrollY);
            const dock = dockRef.current?.offsetHeight || DOCK_ESTIMATE;
            // Safari encoge y estira su barra al desplazarse: eso no es un cambio de ventana.
            if (w === last.w && top === last.top && dock === last.dock && Math.abs(h - last.h) < 120) return;
            last = { w, h, top, dock };
            const room = h - top - BOARD_TOOLBAR;
            const stacked = Math.min(w, room - dock - 18);
            const side = Math.min(w - SIDE_MIN - SIDE_GAP, room - 16);
            // Margen de 24 px para no saltar de una disposición a otra por poco.
            const useSide = side > stacked + 24;
            setWide(useSide);
            setBoardSize(Math.round(Math.max(280, Math.min(useSide ? side : stacked, 860))));
        };
        const ro = new ResizeObserver(() => measure());
        ro.observe(root);
        ro.observe(document.body);
        measure();
        window.addEventListener('resize', measure);
        return () => { ro.disconnect(); window.removeEventListener('resize', measure); };
    }, []);

    const submitBlocked = useCallback(() => {
        const word = blockDraft.trim();
        if (word.length < 2) return;
        onBlockWord(word);
        setBlockDraft('');
    }, [blockDraft, onBlockWord]);

    const tilesOnBoard = useMemo(() => countTiles(board.letters), [board.letters]);
    const rackCount = rack.trim().length + blanks;

    // Censo de fichas: cuántas quedan por ver y si hay erratas de transcripción.
    const census = useMemo(
        () => censusTiles(board.letters, board.blanks, rack, blanks),
        [board.letters, board.blanks, rack, blanks],
    );
    const invalidRackLetters = useMemo(
        () => Array.from(new Set(rack.toLowerCase().match(/[kw]/g) ?? [])),
        [rack],
    );
    const canSolve = isWorkerReady && !isLoading && rackCount > 0;

    // Con jugadas nuevas se previsualiza la mejor en el tablero sin tocar nada;
    // si cambia el tablero o el atril, la lista se vacía y la selección también.
    useEffect(() => {
        setSelected(moves[0] ?? null);
        stripRef.current?.scrollTo({ left: 0 });
    }, [moves]);

    // La jugada elegida en la fila horizontal se mantiene a la vista con sus botones.
    // Solo desplaza la fila: scrollIntoView movería también la página.
    useEffect(() => {
        const strip = stripRef.current;
        const el = strip?.querySelector<HTMLElement>('[data-selected]');
        if (!strip || !el) return;
        const left = el.offsetLeft - strip.offsetLeft;
        const right = left + el.offsetWidth;
        if (left < strip.scrollLeft) strip.scrollTo({ left, behavior: 'smooth' });
        else if (right > strip.scrollLeft + strip.clientWidth) strip.scrollTo({ left: right - strip.clientWidth, behavior: 'smooth' });
    }, [selected]);

    const applyMove = useCallback((m: BoardMove) => {
        let letters = board.letters;
        let blanksRows = board.blanks;
        for (const t of m.tiles) {
            letters = setCell(letters, t.row, t.col, t.letter);
            blanksRows = setCell(blanksRows, t.row, t.col, t.blank ? '1' : '0');
        }
        const next = { letters, blanks: blanksRows };
        onBoardChange(next);
        onRackChange(m.leave ? m.leave.replace(/\*/g, '') : '');
        onBlanksChange(m.leave ? (m.leave.match(/\*/g) ?? []).length : 0);
        setSelected(null);
        onMoveApplied(m, next);
        onShowToast(`Jugada aplicada: ${m.word.toUpperCase()} (+${m.score})`);
    }, [board, onBoardChange, onRackChange, onBlanksChange, onShowToast, onMoveApplied]);

    const collectBoardWords = useCallback(async () => {
        const words = extractBoardWords(board);
        if (words.length === 0) {
            onShowToast('El tablero no contiene palabras completas');
            return;
        }
        setCheckingWords(true);
        try {
            const added = await onCollectBoardWords(words);
            onShowToast(added > 0
                ? `${added} ${added === 1 ? 'palabra nueva detectada' : 'palabras nuevas detectadas'}`
                : 'No se encontraron palabras nuevas');
        } catch (error) {
            onShowToast(error instanceof Error ? error.message : 'No se pudo revisar el tablero');
        } finally {
            setCheckingWords(false);
        }
    }, [board, onCollectBoardWords, onShowToast]);

    const downloadMaintenance = useCallback(() => {
        const files = exportMaintenance(candidateWords, blockedWords);
        const count = Number(!!files.additions) + Number(!!files.removals);
        if (count > 0) onShowToast(`${count} ${count === 1 ? 'lista exportada' : 'listas exportadas'}`);
    }, [candidateWords, blockedWords, onShowToast]);

    const verifyMaintenance = useCallback(async () => {
        setVerifyingMaintenance(true);
        try {
            const applied = await onVerifyMaintenance();
            const total = applied.additions + applied.removals;
            onShowToast(total > 0
                ? `Aplicado: ${applied.additions} altas · ${applied.removals} bajas`
                : 'El diccionario aún no contiene los cambios pendientes');
        } catch (error) {
            onShowToast(error instanceof Error ? error.message : 'No se pudieron comprobar los cambios');
        } finally {
            setVerifyingMaintenance(false);
        }
    }, [onVerifyMaintenance, onShowToast]);

    const rankingOptions = [
        ['auto', 'Auto', 'La estrategia la elige la partida: el marcador y las fichas que quedan'],
        ['equity', 'Óptima', 'Ordena por puntos más el valor de las fichas que te quedas'],
        ['score', 'Puntos', 'Ordena solo por los puntos de esta jugada'],
        ['defensa', 'Defensa', 'Simula la respuesta del rival y descuenta lo que le dejas marcar'],
    ] as const;

    const rankingPills = (
        <div className="segmented flex items-center gap-0.5" role="group" aria-label="Orden de las jugadas">
            {rankingOptions.map(([id, label, title]) => {
                // En «Auto» se marca también, más tenue, la estrategia que ha escogido.
                const chosenByAuto = autoPick?.rankBy === id;
                return (
                    <button
                        key={id}
                        type="button"
                        onClick={() => onRankingChange(id)}
                        aria-pressed={ranking === id}
                        className={`focus-ring h-6 rounded-full text-[11px] font-semibold whitespace-nowrap transition-all ${
                            id === 'auto' ? 'px-2.5' : 'px-2 min-[400px]:px-3'
                        } ${
                            ranking === id ? 'segment-on' : chosenByAuto ? 'text-accent-soft bg-white/[.06]' : 'text-brand-subtle hover:text-white'
                        }`}
                        title={chosenByAuto ? `Elegida por Auto: ${autoPick!.reason}` : title}
                    >
                        {id === 'auto' && <i className="fa-solid fa-wand-magic-sparkles mr-1 text-[10px] hidden min-[400px]:inline" />}
                        {label}
                    </button>
                );
            })}
        </div>
    );

    /** Avisos del atril y del censo; solo aparecen si hay algo que revisar. */
    const warnings = (invalidRackLetters.length > 0 || census.impossible.length > 0) && (
        <div className="text-[11px] leading-snug">
            {invalidRackLetters.length > 0 && (
                <div className="text-red-300/90">
                    <i className="fa-solid fa-circle-exclamation mr-1.5" />
                    No existen fichas de {invalidRackLetters.join(', ').toUpperCase()} en este juego.
                </div>
            )}
            {census.impossible.length > 0 && (
                <div className="text-amber-300/90">
                    <i className="fa-solid fa-triangle-exclamation mr-1.5" />
                    Has contado {census.impossible.map(i => `${i.counted} ${i.letter.toUpperCase()} (solo hay ${i.max})`).join(', ')}.
                    Revisa el tablero.
                </div>
            )}
        </div>
    );

    const censusLine = (
        <span className="text-brand-subtle/70">
            <i className="fa-solid fa-bag-shopping mr-1.5 opacity-70" />
            Sin ver: <strong className="text-brand-subtle">{census.unseen}</strong>
            {census.unseenBlanks > 0 && (
                <> · {census.unseenBlanks} {census.unseenBlanks > 1 ? 'comodines' : 'comodín'}</>
            )}
            <span className="text-brand-subtle/60"> (bolsa + rival)</span>
        </span>
    );

    const rackInput = (
        <input
            id="board-rack"
            type="text"
            value={rack}
            onChange={e => onRackChange(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && canSolve) { e.preventDefault(); e.currentTarget.blur(); onSolve(); } }}
            placeholder="Tu atril"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="search"
            disabled={!isWorkerReady}
            aria-label="Tu atril"
            className={`w-full min-w-0 px-4 h-12 surface-inset rounded-full focus:outline-none focus:border-accent/70 focus:ring-4 focus:ring-accent/20 transition-all text-xl font-mono font-bold placeholder:text-sm placeholder:font-sans placeholder:font-normal placeholder:tracking-normal placeholder:normal-case placeholder-brand-subtle/50 text-white disabled:opacity-40 uppercase tracking-[0.2em] ${
                invalidRackLetters.length > 0 ? 'border-red-400/60' : ''
            }`}
        />
    );

    const blanksPicker = (
        <div className="segmented h-12 flex items-center gap-0.5 shrink-0" role="group" aria-label="Comodines en el atril" title="Comodines">
            {[0, 1, 2].map(n => (
                <button
                    key={n}
                    type="button"
                    onClick={() => onBlanksChange(n)}
                    aria-pressed={blanks === n}
                    aria-label={`${n} comodines`}
                    className={`focus-ring w-9 h-full rounded-full text-sm font-bold transition-all ${
                        blanks === n ? 'segment-on !text-ios-yellow' : 'text-brand-subtle hover:text-white'
                    }`}
                >{n}</button>
            ))}
        </div>
    );

    const solveButton = (compact: boolean) => (
        <button
            type="button"
            onClick={onSolve}
            disabled={!canSolve}
            className={`focus-ring h-12 rounded-full btn-primary text-white font-bold tracking-tight transition-all disabled:opacity-40 disabled:cursor-not-allowed disabled:shadow-none flex items-center justify-center shrink-0 ${
                compact ? 'px-4' : 'w-full px-6'
            }`}
            aria-label="Mejor jugada"
        >
            {isLoading ? (
                <><i className="fa-solid fa-circle-notch fa-spin" /><span className={compact ? 'hidden min-[520px]:inline ml-2' : 'ml-2.5'}>Calculando…</span></>
            ) : loadError ? (
                <><i className="fa-solid fa-triangle-exclamation" /><span className={compact ? 'hidden min-[520px]:inline ml-2' : 'ml-2'}>Sin diccionario</span></>
            ) : !isWorkerReady ? (
                <><i className="fa-solid fa-circle-notch fa-spin" /><span className={compact ? 'hidden min-[520px]:inline ml-2' : 'ml-2.5'}>Cargando…</span></>
            ) : (
                <><i className="fa-solid fa-trophy" /><span className={compact ? 'hidden min-[440px]:inline ml-2' : 'ml-2.5'}>Mejor jugada</span></>
            )}
        </button>
    );

    /** Marcador de la partida: lo usa «Auto» para decidir cómo jugar. */
    const scoreInput = (who: 'me' | 'rival', label: string) => (
        <input
            type="text"
            inputMode="numeric"
            pattern="[0-9]*"
            value={scores[who] ?? ''}
            onChange={e => {
                const digits = e.target.value.replace(/\D/g, '').slice(0, 4);
                onScoresChange({ ...scores, [who]: digits === '' ? undefined : Number(digits) });
            }}
            onFocus={e => e.currentTarget.select()}
            placeholder={label}
            aria-label={who === 'me' ? 'Tus puntos' : 'Puntos del rival'}
            disabled={!isWorkerReady}
            className={`w-[3.4rem] h-8 px-1 rounded-full surface-inset text-center text-xs font-mono font-bold focus:outline-none focus:ring-2 focus:ring-accent/30 placeholder:font-sans placeholder:font-normal placeholder-brand-subtle/50 disabled:opacity-40 ${
                who === 'me' ? 'text-ios-green' : 'text-brand-text'
            }`}
        />
    );
    const scoreDiff = scores.me !== undefined && scores.rival !== undefined ? scores.me - scores.rival : null;
    const scoreboard = (
        <div
            className="flex items-center gap-1 shrink-0"
            role="group"
            aria-label="Marcador"
            title={scoreDiff === null
                ? 'Anota el marcador y la estrategia Auto se adapta a cómo va la partida'
                : `Diferencia: ${scoreDiff > 0 ? '+' : ''}${scoreDiff}`}
        >
            {scoreInput('me', 'Tú')}
            <span className="text-brand-subtle/50 text-xs">–</span>
            {scoreInput('rival', 'Rival')}
            {pendingPlay && (
                <button
                    type="button"
                    onClick={onClaimPlay}
                    title={`${pendingPlay.word}: +${pendingPlay.score} para el rival. Toca si la jugaste tú.`}
                    aria-label={`${pendingPlay.word} suma ${pendingPlay.score} al rival. Pasar a tu marcador`}
                    className="h-6 px-1.5 rounded-full surface-inset text-[10px] font-mono font-bold text-accent-soft whitespace-nowrap"
                >
                    +{pendingPlay.score}
                </button>
            )}
        </div>
    );

    const boardToolbar = (
        <div className="flex items-center gap-1.5 min-w-0">
            <span className="text-[11px] text-brand-subtle/70 mr-1 whitespace-nowrap hidden min-[760px]:inline">
                {tilesOnBoard} fichas
            </span>
            {scoreboard}
            <button
                type="button"
                onClick={() => setImporting(true)}
                className="focus-ring tile rounded-full h-8 px-3 text-xs text-brand-text hover:text-white transition-colors font-semibold whitespace-nowrap"
                title="Leer el tablero desde una captura de pantalla"
            >
                <i className="fa-solid fa-camera text-accent-soft" /><span className="ml-1.5 hidden min-[480px]:inline">Leer captura</span>
            </button>
            <button
                type="button"
                onClick={onClearGame}
                className="focus-ring tile rounded-full h-8 px-3 text-xs text-brand-subtle/80 hover:text-red-300 transition-colors whitespace-nowrap"
                title="Vaciar partida: tablero limpio y marcador a 0"
                aria-label="Vaciar partida"
            >
                <i className="fa-solid fa-trash-can" /><span className="ml-1.5 hidden min-[600px]:inline">Vaciar</span>
            </button>
        </div>
    );

    const moveActions = (m: BoardMove, size: 'sm' | 'md') => (
        <span className={`flex items-center shrink-0 ${size === 'sm' ? 'gap-1' : 'ml-auto gap-3'}`}>
            <button
                type="button"
                onClick={e => { e.stopPropagation(); onBlockWord(m.word); }}
                className={size === 'sm'
                    ? 'focus-ring h-9 w-9 rounded-full text-brand-subtle/80 hover:text-ios-red hover:bg-[#ff453a]/15 transition-colors'
                    : 'focus-ring text-brand-subtle/70 hover:text-red-300 font-semibold'}
                title={`Vetar ${m.word.toUpperCase()}: no volverá a sugerirse`}
                aria-label={`Vetar ${m.word.toUpperCase()}`}
            >
                <i className={`fa-solid fa-ban ${size === 'md' ? 'mr-1' : ''}`} />{size === 'md' && 'No vale'}
            </button>
            <button
                type="button"
                onClick={e => { e.stopPropagation(); applyMove(m); }}
                className={size === 'sm'
                    ? 'focus-ring h-9 px-3.5 rounded-full btn-primary text-white text-xs font-bold'
                    : 'focus-ring text-accent-soft hover:text-white font-semibold'}
            >
                <i className="fa-solid fa-check mr-1" />Aplicar
            </button>
        </span>
    );

    const moveMeta = (m: BoardMove) => (
        <>
            <span className="font-mono">
                <i className={`fa-solid fa-arrow-${m.direction === 'H' ? 'right' : 'down'} mr-1`} />
                {moveLabel(m)}
            </span>
            {m.risk !== undefined && (
                <span
                    className={m.risk >= 45 ? 'text-red-300/85' : m.risk >= 30 ? 'text-amber-300/80' : 'text-emerald-300/80'}
                    title="Lo que marcaría el rival justo después, según la simulación"
                >
                    <i className="fa-solid fa-shield-halved mr-1" />~{Math.round(m.risk)}
                </span>
            )}
            {m.leave !== undefined && m.leave !== '' && (
                <span className={m.leaveQuality === 'good' ? 'text-emerald-300/80' : m.leaveQuality === 'warn' ? 'text-amber-300/80' : ''}>
                    deja {m.leave.toUpperCase()}
                    {m.leaveValue !== 0 && (
                        <span className="opacity-70"> ({m.leaveValue > 0 ? '+' : ''}{m.leaveValue})</span>
                    )}
                </span>
            )}
        </>
    );

    const moveKey = (m: BoardMove, i: number) => `${m.word}-${m.row}-${m.col}-${m.direction}-${i}`;

    /** Lista vertical: columna lateral a pantalla completa. */
    const movesList = (
        <ol className="flex flex-col gap-1.5 overflow-y-auto pr-1 min-h-0 flex-1">
            {moves.map((m, i) => {
                const isSel = selected === m;
                return (
                    <li key={moveKey(m, i)}>
                        <div
                            onMouseEnter={() => setSelected(m)}
                            onClick={() => setSelected(m)}
                            className={`rounded-2xl px-3 py-2.5 cursor-pointer transition-all ${
                                isSel ? 'bg-accent/15 shadow-[inset_0_0_0_1.5px_rgba(100,176,255,.5)]' : 'tile hover:bg-white/[.04]'
                            }`}
                        >
                            <div className="flex items-baseline gap-2">
                                <span className="text-lg font-bold text-ios-green font-mono w-11 text-right shrink-0">{m.score}</span>
                                <span className="font-bold uppercase tracking-wide truncate">{m.word}</span>
                                {m.bingo && (
                                    <span className="text-[9px] font-bold uppercase bg-[#ffd60a]/20 text-ios-yellow rounded px-1.5 py-0.5 shrink-0">Bingo</span>
                                )}
                            </div>
                            <div className="flex items-center gap-2.5 mt-1 text-[11px] text-brand-subtle/70 flex-wrap">
                                {moveMeta(m)}
                                {isSel && moveActions(m, 'md')}
                            </div>
                        </div>
                    </li>
                );
            })}
        </ol>
    );

    /** Fila horizontal: pantalla partida. El tablero queda a la vista mientras eliges. */
    const movesStrip = (
        <ol ref={stripRef} className="move-strip flex gap-1.5 overflow-x-auto h-[54px] items-stretch">
            {moves.map((m, i) => {
                const isSel = selected === m;
                return (
                    <li key={moveKey(m, i)} data-selected={isSel || undefined} className="shrink-0">
                        <div
                            onClick={() => setSelected(m)}
                            className={`h-full rounded-2xl pl-3 pr-1.5 flex items-center gap-2 cursor-pointer transition-all ${
                                isSel ? 'bg-accent/15 shadow-[inset_0_0_0_1.5px_rgba(100,176,255,.55)]' : 'tile'
                            }`}
                        >
                            <div className="min-w-0 pr-1">
                                <div className="flex items-baseline gap-1.5 whitespace-nowrap">
                                    <span className="text-base font-bold text-ios-green font-mono">{m.score}</span>
                                    <span className="text-sm font-bold uppercase tracking-wide">{m.word}</span>
                                    {m.bingo && <span className="text-[9px] font-bold uppercase bg-[#ffd60a]/20 text-ios-yellow rounded px-1 py-px">Bingo</span>}
                                </div>
                                <div className="flex items-center gap-2 text-[10px] text-brand-subtle/70 whitespace-nowrap">
                                    {moveMeta(m)}
                                </div>
                            </div>
                            {isSel && moveActions(m, 'sm')}
                        </div>
                    </li>
                );
            })}
        </ol>
    );

    const emptyHint = (
        <p className="text-xs text-brand-subtle/60 leading-relaxed">
            Copia el tablero, escribe tu atril y pulsa <strong className="text-brand-subtle">Mejor jugada</strong>.
            {wide && ' Se calculan todas las colocaciones legales con multiplicadores, cruzadas y el bonus de 7 fichas.'}
        </p>
    );

    const extras = (
        <div className="flex flex-col gap-3">
            {/* Palabras vetadas */}
            <div>
                <button
                    type="button"
                    onClick={() => setShowBlocked(v => !v)}
                    className="focus-ring text-xs text-brand-subtle/70 hover:text-white transition-colors flex items-center gap-2 py-1"
                >
                    <i className={`fa-solid fa-chevron-${showBlocked ? 'down' : 'right'} text-[10px]`} />
                    <i className="fa-solid fa-ban" />
                    Palabras vetadas
                    {blockedWords.length > 0 && (
                        <span className="bg-red-500/15 text-red-200/90 rounded-md px-1.5 py-0.5 font-semibold">
                            {blockedWords.length}
                        </span>
                    )}
                </button>

                {showBlocked && (
                    <div className="surface-inset rounded-2xl p-3 mt-2">
                        <p className="text-[11px] text-brand-subtle/60 mb-2.5 leading-relaxed">
                            Una palabra vetada no se sugiere ni como jugada ni como cruzada.
                        </p>

                        <form
                            onSubmit={e => { e.preventDefault(); submitBlocked(); }}
                            className="flex gap-2 mb-3"
                        >
                            <input
                                type="text"
                                value={blockDraft}
                                onChange={e => setBlockDraft(e.target.value)}
                                placeholder="Escribe una palabra…"
                                autoCapitalize="none"
                                autoCorrect="off"
                                spellCheck={false}
                                aria-label="Vetar una palabra a mano"
                                className="flex-1 min-w-0 px-3 py-2 surface-inset rounded-xl text-sm font-mono uppercase text-white placeholder:normal-case placeholder:font-sans placeholder-brand-subtle/55 focus:outline-none focus:ring-2 focus:ring-accent/20 transition-all"
                            />
                            <button
                                type="submit"
                                disabled={blockDraft.trim().length < 2}
                                className="focus-ring px-3.5 py-2 rounded-xl bg-red-500/15 text-red-200 text-xs font-semibold hover:bg-red-500/25 transition-colors disabled:opacity-40"
                            >
                                <i className="fa-solid fa-ban mr-1.5" />Vetar
                            </button>
                        </form>

                        {blockedWords.length > 0 && (
                            <div className="flex flex-wrap gap-1.5 mb-1">
                                {blockedWords.map(word => (
                                    <button
                                        key={word}
                                        type="button"
                                        onClick={() => onUnblockWord(word)}
                                        className="focus-ring rounded-lg px-2.5 py-1 text-[11px] font-mono uppercase bg-red-500/10 text-red-200/90 hover:bg-emerald-500/15 hover:text-emerald-300 transition-colors group"
                                        title={`Volver a permitir ${word.toUpperCase()}`}
                                    >
                                        {word}
                                        <i className="fa-solid fa-rotate-left ml-1.5 opacity-0 group-hover:opacity-100 transition-opacity" />
                                    </button>
                                ))}
                            </div>
                        )}
                    </div>
                )}
            </div>

            {/* Mantenimiento del diccionario: esta lista nunca entra en el motor. */}
            <div>
                <button
                    type="button"
                    onClick={() => setShowMaintenance(value => !value)}
                    className="focus-ring text-xs text-brand-subtle/70 hover:text-white transition-colors flex items-center gap-2 py-1"
                >
                    <i className={`fa-solid fa-chevron-${showMaintenance ? 'down' : 'right'} text-[10px]`} />
                    <i className="fa-solid fa-screwdriver-wrench" />
                    Mantenimiento
                    {candidateWords.length + blockedWords.length > 0 && (
                        <span className="bg-amber-500/15 text-amber-200/90 rounded-md px-1.5 py-0.5 font-semibold">
                            {candidateWords.length + blockedWords.length}
                        </span>
                    )}
                </button>

                {showMaintenance && (
                    <div className="surface-inset rounded-2xl p-3 mt-2">
                        <p className="text-[11px] text-brand-subtle/60 mb-3 leading-relaxed">
                            Prepara las altas detectadas y las palabras vetadas que deben eliminarse. Las altas no afectan al juego; las bajas siguen vetadas hasta comprobar que ya se retiraron del diccionario.
                        </p>
                        <div className="flex gap-2 mb-3">
                            <button
                                type="button"
                                onClick={collectBoardWords}
                                disabled={!isWorkerReady || checkingWords || tilesOnBoard === 0}
                                className="focus-ring flex-1 px-3 py-2 rounded-xl bg-accent/15 text-accent-soft text-xs font-semibold hover:bg-accent/25 transition-colors disabled:opacity-40"
                            >
                                <i className={`fa-solid ${checkingWords ? 'fa-circle-notch fa-spin' : 'fa-magnifying-glass'} mr-1.5`} />
                                {checkingWords ? 'Revisando…' : 'Revisar tablero'}
                            </button>
                            <button
                                type="button"
                                onClick={downloadMaintenance}
                                disabled={candidateWords.length + blockedWords.length === 0}
                                className="focus-ring px-3 py-2 rounded-xl tile text-brand-subtle hover:text-white text-xs font-semibold transition-colors disabled:opacity-40"
                            >
                                <i className="fa-solid fa-download mr-1.5" />Exportar
                            </button>
                        </div>
                        <div className="grid grid-cols-2 gap-2 mb-3 text-[11px]">
                            <div className="rounded-xl bg-emerald-500/[.07] px-2.5 py-2 text-emerald-200/80">
                                <strong className="block text-base">{candidateWords.length}</strong> altas pendientes
                            </div>
                            <div className="rounded-xl bg-red-500/[.07] px-2.5 py-2 text-red-200/80">
                                <strong className="block text-base">{blockedWords.length}</strong> bajas pendientes
                            </div>
                        </div>
                        {candidateWords.length > 0 && (
                            <div className="mb-3">
                                <p className="text-[10px] font-semibold uppercase tracking-wider text-emerald-300/70 mb-1.5">Añadir</p>
                                <div className="flex flex-wrap gap-1.5">
                                {candidateWords.map(word => (
                                    <button
                                        key={word}
                                        type="button"
                                        onClick={() => onRemoveCandidate(word)}
                                        className="focus-ring rounded-lg px-2.5 py-1 text-[11px] font-mono uppercase bg-amber-500/10 text-amber-200/90 hover:bg-red-500/15 hover:text-red-200 transition-colors group"
                                        title={`Quitar ${word.toUpperCase()} de la lista`}
                                    >
                                        {word}<i className="fa-solid fa-xmark ml-1.5 opacity-0 group-hover:opacity-100 transition-opacity" />
                                    </button>
                                ))}
                                </div>
                            </div>
                        )}
                        {blockedWords.length > 0 && (
                            <div className="mb-3">
                                <p className="text-[10px] font-semibold uppercase tracking-wider text-red-300/70 mb-1.5">Eliminar</p>
                                <div className="flex flex-wrap gap-1.5">
                                    {blockedWords.map(word => (
                                        <span key={word} className="rounded-lg px-2.5 py-1 text-[11px] font-mono uppercase bg-red-500/10 text-red-200/90">
                                            {word}
                                        </span>
                                    ))}
                                </div>
                            </div>
                        )}
                        <button
                            type="button"
                            onClick={verifyMaintenance}
                            disabled={!isWorkerReady || verifyingMaintenance || candidateWords.length + blockedWords.length === 0}
                            className="focus-ring w-full px-3 py-2 rounded-xl tile text-brand-subtle hover:text-white text-xs font-semibold transition-colors disabled:opacity-40"
                            title="Limpia únicamente los cambios que ya estén presentes en el diccionario instalado"
                        >
                            <i className={`fa-solid ${verifyingMaintenance ? 'fa-circle-notch fa-spin' : 'fa-circle-check'} mr-1.5`} />
                            {verifyingMaintenance ? 'Comprobando…' : 'Comprobar cambios aplicados'}
                        </button>
                    </div>
                )}
            </div>
        </div>
    );

    const board_ = (
        <ScrabbleBoard
            board={board}
            onChange={onBoardChange}
            preview={selected?.tiles ?? null}
            disabled={!isWorkerReady}
            size={boardSize}
            toolbar={boardToolbar}
        />
    );

    return (
        <>
        {importing && (
            <ScreenshotImport
                onApply={onImportBoard}
                onClose={() => setImporting(false)}
                onShowToast={onShowToast}
            />
        )}
        <div ref={rootRef}>
        {wide ? (
            /* --- Pantalla completa: tablero a la izquierda, atril y jugadas a la derecha --- */
            <div className="flex gap-5 items-stretch">
                <div className="shrink-0" style={boardSize ? { width: boardSize } : undefined}>{board_}</div>

                <div className="relative flex-1 min-w-[320px]">
                    <div className="absolute inset-0 flex flex-col gap-3 overflow-y-auto pr-0.5">
                        <div className="flex gap-2">
                            {rackInput}
                            {blanksPicker}
                        </div>
                        <div className="flex items-center gap-3 flex-wrap text-[11px] -mt-1 ml-0.5">
                            {censusLine}
                            {rackCount > 7 && (
                                <span className="text-amber-300/80"><i className="fa-solid fa-triangle-exclamation mr-1" />{rackCount} fichas</span>
                            )}
                        </div>
                        {warnings}
                        {solveButton(false)}

                        <div className="surface-inset rounded-[22px] p-3 flex-1 min-h-[220px] flex flex-col">
                            {isLoading ? (
                                <div className="flex-1 flex items-center justify-center"><Spinner /></div>
                            ) : !hasSearched ? (
                                <div className="p-1">{emptyHint}</div>
                            ) : moves.length === 0 ? (
                                <p className="text-xs text-brand-subtle/60 p-1">No hay ninguna jugada legal con ese atril en este tablero.</p>
                            ) : (
                                <>
                                    <div className="flex items-center justify-between gap-2 pb-2.5">
                                        {rankingPills}
                                        <span className="text-[11px] text-brand-subtle/70 whitespace-nowrap">
                                            {totalMoves.toLocaleString('es')} legales
                                        </span>
                                    </div>
                                    {autoPick && (
                                        <p className="text-[11px] leading-snug text-accent-soft/90 -mt-1 pb-2.5" role="status">
                                            <i className="fa-solid fa-wand-magic-sparkles mr-1.5" />{autoPick.reason}
                                        </p>
                                    )}
                                    {movesList}
                                </>
                            )}
                        </div>

                        {extras}
                    </div>
                </div>
            </div>
        ) : (
            /* --- Pantalla partida / estrecha: tablero arriba y un dock fijo abajo --- */
            <div className="flex flex-col">
                {board_}

                <div
                    ref={dockRef}
                    className="glass-thick sticky bottom-0 z-20 mt-2.5 -mx-1 rounded-[24px] p-2"
                    style={{ paddingBottom: 'max(0.5rem, env(safe-area-inset-bottom))' }}
                >
                    <div className="flex items-center gap-1.5">
                        <div className="flex-1 min-w-0">{rackInput}</div>
                        {blanksPicker}
                        {solveButton(true)}
                    </div>

                    <div className="mt-2 h-[84px] flex flex-col justify-center">
                        {isLoading ? (
                            <div className="flex items-center justify-center gap-2 text-xs text-brand-subtle">
                                <i className="fa-solid fa-circle-notch fa-spin text-accent-soft" />Calculando jugadas…
                            </div>
                        ) : hasSearched && moves.length > 0 ? (
                            <>
                                <div className="flex items-center justify-between gap-2 mb-1.5 h-7">
                                    {rankingPills}
                                    <span
                                        className={`text-[11px] whitespace-nowrap truncate ${autoPick ? 'text-accent-soft/90' : 'text-brand-subtle/70'}`}
                                        title={autoPick?.reason}
                                    >
                                        {autoPick ? autoPick.short : `${totalMoves.toLocaleString('es')} legales`}
                                    </span>
                                </div>
                                {movesStrip}
                            </>
                        ) : (
                            <div className="px-1 flex flex-col gap-1 overflow-hidden">
                                {hasSearched
                                    ? <p className="text-xs text-brand-subtle/70">No hay ninguna jugada legal con ese atril en este tablero.</p>
                                    : warnings || emptyHint}
                                <div className="text-[11px] flex items-center gap-3 flex-wrap">
                                    {censusLine}
                                    {rackCount > 7 && (
                                        <span className="text-amber-300/80"><i className="fa-solid fa-triangle-exclamation mr-1" />{rackCount} fichas</span>
                                    )}
                                </div>
                            </div>
                        )}
                    </div>
                </div>

                <div className="mt-4 px-1">{extras}</div>
            </div>
        )}
        </div>
        </>
    );
};

export default BoardPanel;
