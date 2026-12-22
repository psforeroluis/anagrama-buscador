import React, { useState, useCallback, useEffect, useRef, useLayoutEffect, useMemo } from 'react';
import Header from './components/Header';
import WordInput from './components/WordInput';
import Results from './components/Results';
import Toast, { ToastAction } from './components/Toast';
import BoardPanel from './components/BoardPanel';
import GameSwitcher from './components/GameSwitcher';
import { FoundWord, SearchMode, BoardSlot, BoardMove, BoardState, StrategyChoice, GameScores } from './types';
import { pickStrategy, StrategyPick } from './services/autoStrategy';
import { censusTiles, countTiles, emptyBoard } from './services/boardLayout';
import { continuesFrom, detectPlay } from './services/playScore';
import {
    Game, SaveOrigin, createGame, deleteGame, initGames, listDeletedGames, listGames, nextGameName, purgeDeleted, saveGame,
    getActiveId, setActiveId as persistActiveId,
} from './services/gamesStore';
import { blockWord, loadBlocked, saveBlocked, unblockWord } from './services/wordBlocklist';
import { addCandidates, loadCandidates, removeCandidate, saveCandidates } from './services/wordCandidates';
import { backupIsDue, deliverBackupFile, getLastBackupAt, prepareBackupFile, restoreBackup, ShareNeedsTapError } from './services/backup';
import { requestPersistentStorage } from './services/storagePersistence';

const slotsToPattern = (slots: BoardSlot[]): string =>
    slots.length === 0 ? '' : slots.map(s => s.letter || '?').join('');

type WorkerMessage =
    | { type: 'ready'; size: number }
    | { type: 'result'; data: FoundWord[]; requestId?: number }
    | { type: 'boardResult'; data: BoardMove[]; total: number; requestId?: number }
    | { type: 'checkWord'; word: string; known: boolean }
    | { type: 'checkWords'; unknown: string[]; requestId?: number }
    | { type: 'error'; operation: string; requestId?: number };

type Tab = 'buscador' | 'tablero';

const App: React.FC = () => {
    // --- Input state ---
    const [rackLetters, setRackLetters] = useState('');
    const [blanks, setBlanks] = useState(0);
    const [boardSlots, setBoardSlots] = useState<BoardSlot[]>([]);
    const [parallelMode, setParallelMode] = useState(false);

    // --- Search results ---
    const [foundWords, setFoundWords] = useState<FoundWord[]>([]);
    const [isLoading, setIsLoading] = useState(false);
    const [isWorkerReady, setIsWorkerReady] = useState(false);
    const [loadError, setLoadError] = useState(false);
    const [hasSearched, setHasSearched] = useState(false);
    const [searchMode, setSearchMode] = useState<SearchMode>('anagram');
    const [activeLettersQuery, setActiveLettersQuery] = useState('');
    const [activePatternQuery, setActivePatternQuery] = useState('');
    const [toastMessage, setToastMessage] = useState<string | null>(null);
    const [toastAction, setToastAction] = useState<ToastAction | null>(null);
    const [toastTone, setToastTone] = useState<'info' | 'error'>('info');

    // --- Modo tablero (una partida activa entre varias) ---
    // Se abre en la última pestaña usada: en el iPad, junto al juego, casi siempre es el tablero.
    const [tab, setTabState] = useState<Tab>(() => {
        try { return localStorage.getItem('anagrama.tab') === 'tablero' ? 'tablero' : 'buscador'; } catch { return 'buscador'; }
    });
    const setTab = useCallback((next: Tab) => {
        setTabState(next);
        try { localStorage.setItem('anagrama.tab', next); } catch { /* modo privado */ }
    }, []);
    const [games, setGames] = useState<Game[]>([]);
    const [activeGameId, setActiveGameId] = useState('');
    const [board, setBoard] = useState<BoardState>(emptyBoard);
    const [boardRack, setBoardRack] = useState('');
    const [boardBlanks, setBoardBlanks] = useState(0);
    const [boardMoves, setBoardMoves] = useState<BoardMove[]>([]);
    const [boardTotal, setBoardTotal] = useState(0);
    const [boardLoading, setBoardLoading] = useState(false);
    const [boardSearched, setBoardSearched] = useState(false);
    const [blockedWords, setBlockedWords] = useState<string[]>(loadBlocked);
    const [candidateWords, setCandidateWords] = useState<string[]>(loadCandidates);
    // Por defecto la estrategia la decide la partida. Elegir una a mano solo
    // dura hasta que cambias de partida: cada una vuelve a «Auto».
    const [ranking, setRanking] = useState<StrategyChoice>('auto');
    const [scores, setScores] = useState<GameScores>({});
    /** La elección automática que produjo las jugadas que se ven ahora. */
    const [usedPick, setUsedPick] = useState<StrategyPick | null>(null);
    /**
     * Tablero y puntos del rival al empezar su turno. Las fichas que escribes a
     * mano desde entonces son su jugada y se suman solas a su marcador.
     */
    const [turnBase, setTurnBase] = useState<{ board: BoardState; rival?: number }>(() => ({ board: emptyBoard() }));

    /** Pone en pantalla una partida: tablero, atril, marcador y estrategia de cero. */
    const showGame = useCallback((game: Game) => {
        setBoard(game.board);
        setBoardRack(game.rack);
        setBoardBlanks(game.blanks);
        setScores({ me: game.myScore, rival: game.rivalScore });
        setTurnBase({ board: game.board, rival: game.rivalScore });
        setRanking('auto');
        setUsedPick(null);
    }, []);

    const toastTimerRef = useRef<number | null>(null);
    const closeToast = useCallback(() => {
        if (toastTimerRef.current !== null) clearTimeout(toastTimerRef.current);
        setToastMessage(null);
        setToastAction(null);
    }, []);

    // Los avisos con acción (deshacer) duran más: hay que darte tiempo a leerlos.
    // Con `persistent` no desaparece solo (hasta que se cierre); con `error` se anuncia como alerta.
    const showToast = useCallback((msg: string, action?: ToastAction, options?: { error?: boolean; persistent?: boolean }) => {
        setToastMessage(msg);
        setToastAction(action ?? null);
        setToastTone(options?.error ? 'error' : 'info');
        if (toastTimerRef.current !== null) clearTimeout(toastTimerRef.current);
        if (options?.persistent) return;
        toastTimerRef.current = window.setTimeout(() => {
            setToastMessage(null);
            setToastAction(null);
        }, action ? 9000 : 3000);
    }, []);

    const workerRef = useRef<Worker | null>(null);
    const searchRequestRef = useRef(0);
    const boardRequestRef = useRef(0);
    const wordCheckRequestRef = useRef(0);
    const wordCheckResolversRef = useRef(new Map<number, {
        resolve: (words: string[]) => void;
        reject: (error: Error) => void;
        timer: number;
    }>());
    const rejectWordChecks = useCallback((message: string) => {
        for (const pending of wordCheckResolversRef.current.values()) {
            clearTimeout(pending.timer);
            pending.reject(new Error(message));
        }
        wordCheckResolversRef.current.clear();
    }, []);

    const [saveStatus, setSaveStatus] = useState<'saved' | 'saving' | 'error'>('saved');
    const pendingWrites = useRef(new Set<Promise<void>>());
    const failedGames = useRef(new Map<string, Game>());
    const persistGame = useCallback((game: Game, origin: SaveOrigin = 'edit') => {
        setSaveStatus('saving');
        const operation = saveGame(game, origin);
        pendingWrites.current.add(operation);
        operation.then(() => {
            pendingWrites.current.delete(operation);
            failedGames.current.delete(game.id);
            if (pendingWrites.current.size === 0) setSaveStatus(failedGames.current.size ? 'error' : 'saved');
        }, () => {
            pendingWrites.current.delete(operation);
            failedGames.current.set(game.id, game);
            setSaveStatus('error');
            showToast('No se pudo guardar la partida. Conserva esta pestaña abierta e inténtalo de nuevo.', undefined, { error: true });
        });
        return operation;
    }, [showToast]);

    // --- Web Worker ---
    useEffect(() => {
        const controller = new AbortController();
        let worker: Worker | undefined;
        let workerUrl: string | undefined;
        const init = async () => {
            try {
                const [wRes, dRes] = await Promise.all([
                    fetch('/services/anagramSolver.ts', { signal: controller.signal }),
                    fetch('/services/dictionary.txt', { signal: controller.signal }),
                ]);
                if (!wRes.ok || !dRes.ok) throw new Error('Failed to load');
                const [script, dict] = await Promise.all([wRes.text(), dRes.text()]);
                if (controller.signal.aborted) return;
                workerUrl = URL.createObjectURL(new Blob([script], { type: 'application/javascript' }));
                worker = new Worker(workerUrl);
                workerRef.current = worker;
                worker.onmessage = (e: MessageEvent<WorkerMessage>) => {
                    if (e.data.type === 'ready') setIsWorkerReady(true);
                    else if (e.data.type === 'result') {
                        if (e.data.requestId !== searchRequestRef.current) return;
                        setFoundWords(e.data.data);
                        setIsLoading(false);
                    }
                    else if (e.data.type === 'checkWord') {
                        // Vetar algo que el diccionario no tiene no cambia nada;
                        // más vale decirlo que dejar creer que se ha hecho algo.
                        if (!e.data.known) {
                            showToast(`${e.data.word.toUpperCase()} no está en el diccionario: vetarla no cambia nada`);
                        }
                    }
                    else if (e.data.type === 'checkWords') {
                        const pending = e.data.requestId === undefined
                            ? undefined
                            : wordCheckResolversRef.current.get(e.data.requestId);
                        if (pending && e.data.requestId !== undefined) {
                            wordCheckResolversRef.current.delete(e.data.requestId);
                            clearTimeout(pending.timer);
                            pending.resolve(e.data.unknown);
                        }
                    }
                    else if (e.data.type === 'error') {
                        if (e.data.operation === 'checkWords' && e.data.requestId !== undefined) {
                            const pending = wordCheckResolversRef.current.get(e.data.requestId);
                            if (pending) {
                                wordCheckResolversRef.current.delete(e.data.requestId);
                                clearTimeout(pending.timer);
                                pending.reject(new Error('No se pudo comprobar el diccionario.'));
                            }
                        } else {
                            setIsLoading(false);
                            setBoardLoading(false);
                            showToast('No se pudo completar la búsqueda. Inténtalo de nuevo.', undefined, { error: true });
                        }
                    }
                    else if (e.data.type === 'boardResult') {
                        if (e.data.requestId !== boardRequestRef.current) return;
                        setBoardMoves(e.data.data);
                        setBoardTotal(e.data.total ?? e.data.data.length);
                        setBoardLoading(false);
                    }
                };
                worker.onerror = () => {
                    setIsWorkerReady(false);
                    setIsLoading(false);
                    setBoardLoading(false);
                    setLoadError(true);
                    rejectWordChecks('El diccionario dejó de responder.');
                };
                worker.postMessage({ type: 'init', dictionaryText: dict });
            } catch { if (!controller.signal.aborted) { setIsLoading(false); setLoadError(true); } }
        };
        init();
        return () => {
            controller.abort();
            rejectWordChecks('Se cerró la comprobación del diccionario.');
            worker?.terminate();
            if (workerRef.current === worker) workerRef.current = null;
            if (workerUrl) URL.revokeObjectURL(workerUrl);
        };
    }, [rejectWordChecks, showToast]);

    // --- Search ---
    const handleSearch = useCallback(() => {
        const pattern = slotsToPattern(boardSlots);
        const letters = rackLetters.trim();
        if (!letters && !pattern) return;
        setIsLoading(true);
        setHasSearched(true);
        setActiveLettersQuery(letters);
        setActivePatternQuery(pattern);
        const isParallel = parallelMode && pattern.length > 0;
        const requestId = ++searchRequestRef.current;
        setSearchMode(isParallel ? 'parallel' : letters && pattern ? 'combined' : pattern ? 'pattern' : 'anagram');
        workerRef.current?.postMessage({
            type: 'solve',
            requestId,
            payload: { letters, pattern, blanks, parallelMode: isParallel, blocked: blockedWords },
        });
    }, [rackLetters, boardSlots, blanks, parallelMode, blockedWords]);

    // --- Búsqueda de mejor jugada en el tablero ---
    // La lista de vetadas se pasa explícitamente para poder relanzar la
    // búsqueda con la lista recién cambiada, sin esperar al re-render.
    // Lo que queda en la bolsa: lo que no has visto, menos el atril del
    // rival. Con la bolsa vacía ya no robas, así que el deje deja de contar.
    const bagSize = useMemo(() => {
        const { unseen } = censusTiles(board.letters, board.blanks, boardRack, boardBlanks);
        return Math.max(0, unseen - 7);
    }, [board, boardRack, boardBlanks]);
    const autoPick = useMemo(
        () => pickStrategy(bagSize, scores.me, scores.rival),
        [bagSize, scores],
    );

    const runBoardSearch = useCallback((blocked: string[], choice: StrategyChoice) => {
        if (!boardRack.trim() && boardBlanks === 0) return;
        setBoardLoading(true);
        setBoardSearched(true);
        const rankBy = choice === 'auto' ? autoPick.rankBy : choice;
        setUsedPick(choice === 'auto' ? autoPick : null);
        const requestId = ++boardRequestRef.current;
        workerRef.current?.postMessage({
            type: 'solveBoard',
            requestId,
            payload: {
                board: board.letters,
                blanksBoard: board.blanks,
                rack: boardRack,
                blanks: boardBlanks,
                limit: 120,
                blocked,
                bagSize,
                rankBy,
            },
        });
    }, [board, boardRack, boardBlanks, bagSize, autoPick]);

    const handleSolveBoard = useCallback(
        () => runBoardSearch(blockedWords, ranking),
        [runBoardSearch, blockedWords, ranking],
    );

    const handleRankingChange = useCallback((next: StrategyChoice) => {
        setRanking(next);
        if (boardSearched) runBoardSearch(blockedWords, next);
    }, [boardSearched, runBoardSearch, blockedWords]);

    // La jugada del rival: lo escrito a mano desde que empezó su turno. Mientras
    // la escribes, su marcador va mostrando lo que llevaba más lo que suma.
    const pendingPlay = useMemo(() => detectPlay(turnBase.board, board), [turnBase, board]);
    useEffect(() => {
        if (turnBase.rival === undefined) return;
        const next = turnBase.rival + (pendingPlay?.score ?? 0);
        setScores(prev => (prev.rival === next ? prev : { ...prev, rival: next }));
    }, [turnBase, pendingPlay]);
    // Borrar a mano todas las fichas empieza de cero: lo que escribas después es nuevo.
    useEffect(() => {
        if (countTiles(board.letters) === 0 && countTiles(turnBase.board.letters) > 0) {
            setTurnBase(prev => ({ board, rival: prev.rival }));
        }
    }, [board, turnBase]);

    // Vaciar es empezar otra partida en el mismo sitio: tablero limpio y 0 a 0.
    // Se lleva fichas y puntos de un toque, así que se puede deshacer.
    const gamesRef = useRef(games);
    gamesRef.current = games;
    const activeGameIdRef = useRef(activeGameId);
    activeGameIdRef.current = activeGameId;
    const handleClearGame = useCallback(() => {
        const before = { id: activeGameId, board, scores, turnBase };
        const cleared = emptyBoard();
        setBoard(cleared);
        setScores({ me: 0, rival: 0 });
        setTurnBase({ board: cleared, rival: 0 });
        showToast('Partida vaciada: marcador a 0', {
            label: 'Deshacer',
            icon: 'fa-rotate-left',
            onClick: () => {
                closeToast();
                if (activeGameIdRef.current === before.id) {
                    setBoard(before.board);
                    setScores(before.scores);
                    setTurnBase(before.turnBase);
                    return;
                }
                // Has cambiado de partida entretanto: se recupera sin tocar la que ves.
                const game = gamesRef.current.find(g => g.id === before.id);
                if (!game) return;
                const restored: Game = {
                    ...game, board: before.board,
                    myScore: before.scores.me, rivalScore: before.scores.rival, updatedAt: Date.now(),
                };
                setGames(prev => prev.map(g => g.id === before.id ? restored : g));
                void persistGame(restored);
            },
        });
    }, [activeGameId, board, scores, turnBase, showToast, closeToast, persistGame]);

    // Al aplicar tu jugada se suma a tu marcador, si lo llevas anotado, y la
    // del rival queda cerrada: empieza su siguiente turno.
    const handleMoveApplied = useCallback((m: BoardMove, nextBoard: BoardState) => {
        setScores(prev => (prev.me === undefined ? prev : { ...prev, me: prev.me + m.score }));
        setTurnBase({ board: nextBoard, rival: scores.rival });
    }, [scores.rival]);

    // Cambiar a mano los puntos del rival los da por buenos tal cual.
    const handleScoresChange = useCallback((next: GameScores) => {
        setScores(next);
        if (next.rival !== scores.rival) setTurnBase({ board, rival: next.rival });
    }, [board, scores.rival]);

    // Una captura puede traer la jugada del rival, que se le suma, o una partida
    // ya empezada: entonces sus fichas no son de nadie y se cuenta desde ahí.
    const handleImportBoard = useCallback((next: BoardState) => {
        setBoard(next);
        if (!continuesFrom(turnBase.board, next)) setTurnBase({ board: next, rival: scores.rival });
    }, [turnBase, scores.rival]);

    // La jugada escrita a mano era tuya: sus puntos pasan a tu marcador. Si no
    // lo llevabas anotado, empieza en esos puntos en vez de perderlos.
    const handleClaimPlay = useCallback(() => {
        if (!pendingPlay) return;
        setScores(prev => ({ me: (prev.me ?? 0) + pendingPlay.score, rival: turnBase.rival }));
        setTurnBase(prev => ({ board, rival: prev.rival }));
        showToast(`${pendingPlay.word} (+${pendingPlay.score}) pasa a tu marcador`);
    }, [pendingPlay, turnBase.rival, board, showToast]);

    const handleBlockWord = useCallback((word: string) => {
        const next = blockWord(word);
        setBlockedWords(next);
        showToast(`${word.toUpperCase()} vetada: no volverá a sugerirse`);
        workerRef.current?.postMessage({ type: 'checkWord', payload: { word } });
        if (boardSearched) runBoardSearch(next, ranking);
    }, [boardSearched, runBoardSearch, ranking]);

    const handleUnblockWord = useCallback((word: string) => {
        const next = unblockWord(word);
        setBlockedWords(next);
        showToast(`${word.toUpperCase()} vuelve a estar permitida`);
        if (boardSearched) runBoardSearch(next, ranking);
    }, [boardSearched, runBoardSearch, ranking]);

    const checkUnknownWords = useCallback((words: string[]): Promise<string[]> => {
        if (words.length === 0) return Promise.resolve([]);
        if (!workerRef.current || !isWorkerReady) {
            return Promise.reject(new Error('El diccionario no está disponible.'));
        }
        const requestId = ++wordCheckRequestRef.current;
        return new Promise((resolve, reject) => {
            const timer = window.setTimeout(() => {
                wordCheckResolversRef.current.delete(requestId);
                reject(new Error('La comprobación del diccionario tardó demasiado.'));
            }, 15_000);
            wordCheckResolversRef.current.set(requestId, { resolve, reject, timer });
            workerRef.current!.postMessage({ type: 'checkWords', requestId, payload: { words } });
        });
    }, [isWorkerReady]);

    const handleCollectBoardWords = useCallback(async (words: string[]): Promise<number> => {
        const unknown = await checkUnknownWords(words);
        const before = new Set(loadCandidates());
        const next = addCandidates(unknown);
        setCandidateWords(next);
        return next.filter(word => !before.has(word)).length;
    }, [checkUnknownWords]);

    const handleVerifyMaintenance = useCallback(async (): Promise<{ additions: number; removals: number }> => {
        const additions = loadCandidates();
        const removals = loadBlocked();
        const unknown = new Set(await checkUnknownWords([...new Set([...additions, ...removals])]));

        // Un alta está aplicada cuando ya existe; una baja, cuando ya no existe.
        const pendingAdditions = saveCandidates(additions.filter(word => unknown.has(word)));
        const pendingRemovals = removals.filter(word => !unknown.has(word));
        saveBlocked(pendingRemovals);
        setCandidateWords(pendingAdditions);
        setBlockedWords(pendingRemovals);
        if (boardSearched) runBoardSearch(pendingRemovals, ranking);

        return {
            additions: additions.length - pendingAdditions.length,
            removals: removals.length - pendingRemovals.length,
        };
    }, [checkUnknownWords, boardSearched, runBoardSearch, ranking]);

    const handleRemoveCandidate = useCallback((word: string) => {
        setCandidateWords(removeCandidate(word));
    }, []);

    // La sincronización con Vercel se retiró: borra el token y la copia previa
    // que guardaba en este aparato. Las partidas no se tocan.
    useEffect(() => {
        try {
            localStorage.removeItem('anagrama.sync.v1');
            localStorage.removeItem('anagrama.preSyncBackup.v1');
        } catch { /* modo privado */ }
    }, []);

    // --- Carga inicial de partidas (migra el tablero único de la versión previa) ---
    useEffect(() => {
        let cancelled = false;
        (async () => {
            const loaded = await initGames().catch(() => { setSaveStatus('error'); return [createGame('Partida 1')]; });
            if (cancelled) return;
            const saved = getActiveId();
            const active = loaded.find(g => g.id === saved) ?? loaded[0];
            setGames(loaded);
            setActiveGameId(active.id);
            showGame(active);
        })();
        return () => { cancelled = true; };
    }, []);

    // Sin temporizador: el estado de la lista se actualiza antes del siguiente
    // evento y cada edición queda encolada para persistir, incluso al cambiar.
    const skipSaveRef = useRef(true);
    useLayoutEffect(() => {
        if (!activeGameId) return;
        if (skipSaveRef.current) { skipSaveRef.current = false; return; }
        const current = games.find(g => g.id === activeGameId);
        if (!current) return;
        const updated: Game = {
            ...current, board, rack: boardRack, blanks: boardBlanks,
            myScore: scores.me, rivalScore: scores.rival, updatedAt: Date.now(),
            uses: (current.uses ?? 0) + 1,
        };
        setGames(prev => prev.map(g => g.id === activeGameId ? updated : g));
        void persistGame(updated);
    }, [board, boardRack, boardBlanks, scores, activeGameId, persistGame]);

    const handleSelectGame = useCallback((id: string) => {
        const game = games.find(g => g.id === id);
        if (!game || id === activeGameId) return;
        skipSaveRef.current = true;
        setActiveGameId(id);
        persistActiveId(id);
        showGame(game);
        // Abrir una partida también cuenta como usarla.
        const opened = { ...game, uses: (game.uses ?? 0) + 1, updatedAt: Date.now() };
        setGames(prev => prev.map(g => g.id === id ? opened : g));
        void persistGame(opened, 'usage');
    }, [games, activeGameId, persistGame]);

    const handleCreateGame = useCallback((): Game => {
        const game = createGame(nextGameName(games));
        void persistGame(game);
        skipSaveRef.current = true;
        setGames(prev => [game, ...prev]);
        setActiveGameId(game.id);
        persistActiveId(game.id);
        showGame(game);
        return game;
    }, [games, persistGame]);

    const [lastBackupAt, setLastBackupAt] = useState<number | null>(getLastBackupAt);
    const [storagePersisted, setStoragePersisted] = useState<boolean | null>(null);
    useEffect(() => { void requestPersistentStorage().then(setStoragePersisted); }, []);

    const deliverBackup = useCallback(async (file: File): Promise<void> => {
        try {
            const result = await deliverBackupFile(file);
            if (result === 'cancelled') return;
            setLastBackupAt(getLastBackupAt());
            showToast(result === 'shared' ? 'Copia guardada' : `Copia descargada: ${file.name}`);
        } catch (e) {
            if (!(e instanceof ShareNeedsTapError)) throw e;
            // Preparar la copia tardó demasiado y Safari ya no considera reciente el toque.
            showToast('La copia está lista', {
                label: 'Guardar', icon: 'fa-share-from-square',
                onClick: () => { closeToast(); void deliverBackup(file).catch(() => showToast('No se pudo guardar la copia', undefined, { error: true })); },
            }, { persistent: true });
        }
    }, [showToast, closeToast]);

    const handleExportGames = useCallback(async () => {
        try {
            // Reintenta también el estado actual si una escritura anterior falló.
            for (const failed of failedGames.current.values()) {
                await persistGame(games.find(g => g.id === failed.id) ?? failed);
            }
            const current = games.find(g => g.id === activeGameId);
            if (current) await persistGame({ ...current, board, rack: boardRack, blanks: boardBlanks, myScore: scores.me, rivalScore: scores.rival });
            await Promise.all([...pendingWrites.current]);
            await deliverBackup(await prepareBackupFile());
        } catch {
            showToast('No se pudo generar la copia', undefined, { error: true });
        }
    }, [games, activeGameId, board, boardRack, boardBlanks, scores, persistGame, deliverBackup]);
    const exportGamesRef = useRef(handleExportGames);
    exportGamesRef.current = handleExportGames;

    // Recordatorio, una vez por sesión, si hay cambios sin copia desde hace días.
    const backupReminderChecked = useRef(false);
    useEffect(() => {
        if (backupReminderChecked.current || games.length === 0) return;
        backupReminderChecked.current = true;
        if (!backupIsDue(games, lastBackupAt)) return;
        const days = lastBackupAt === null ? null : Math.floor((Date.now() - lastBackupAt) / 86_400_000);
        showToast(
            days === null ? 'Aún no has guardado ninguna copia de tus partidas' : `Hace ${days} días que no guardas copia de tus partidas`,
            // Por referencia: así exporta el estado del momento del toque, no el de ahora.
            { label: 'Guardar copia', icon: 'fa-floppy-disk', onClick: () => { closeToast(); void exportGamesRef.current(); } },
            { persistent: true },
        );
    }, [games, lastBackupAt, showToast, closeToast]);

    const handleImportGames = useCallback(async (file: File) => {
        try {
            await Promise.all([...pendingWrites.current]);
            const summary = await restoreBackup(await file.text());
            const reloaded = await listGames();
            setGames(reloaded);
            // La copia puede traer palabras vetadas: hay que releerlas o la
            // siguiente búsqueda seguiría usando la lista anterior.
            setBlockedWords(loadBlocked());
            setCandidateWords(loadCandidates());
            const partes = [
                `${summary.games} ${summary.games === 1 ? 'partida' : 'partidas'}`,
                summary.blocked > 0 ? `${summary.blocked} vetadas` : '',
                summary.glyphs > 0 ? `${summary.glyphs} plantillas` : '',
                summary.candidates > 0 ? `${summary.candidates} detectadas` : '',
            ].filter(Boolean);
            showToast(
                summary.games === 0 && summary.blocked === 0 && summary.glyphs === 0 && summary.candidates === 0
                    ? 'La copia no traía nada nuevo'
                    : `Restaurado: ${partes.join(' · ')}`,
            );
        } catch (e) {
            showToast(e instanceof Error ? e.message : 'No se pudo leer la copia', undefined, { error: true });
        }
    }, []);

    const handleRenameGame = useCallback((id: string, name: string) => {
        const game = games.find(g => g.id === id);
        if (!game) return;
        const updated = { ...game, name, updatedAt: Date.now() };
        setGames(prev => prev.map(g => g.id === id ? updated : g));
        void persistGame(updated);
    }, [games, persistGame]);

    const handleDeleteGame = useCallback((id: string) => {
        const deleted = games.find(g => g.id === id);
        const remaining = games.filter(g => g.id !== id);
        // El switcher oculta el botón con una sola partida; por si acaso.
        if (!deleted || remaining.length === 0) return;

        const wasActive = id === activeGameId;
        void deleteGame(id).catch(() => { setSaveStatus('error'); showToast('No se pudo eliminar la partida del almacenamiento.', undefined, { error: true }); });
        setGames(remaining);
        if (wasActive) {
            const next = remaining[0];
            skipSaveRef.current = true;
            setActiveGameId(next.id);
            persistActiveId(next.id);
            showGame(next);
        }

        // Confirmar no basta: un toque de más en el móvil se lleva un tablero
        // entero. Guardamos la partida y ofrecemos deshacer.
        showToast(`«${deleted.name}» eliminada`, {
            label: 'Deshacer',
            icon: 'fa-rotate-left',
            onClick: () => {
                void persistGame(deleted);
                setGames(prev =>
                    prev.some(g => g.id === deleted.id)
                        ? prev
                        : [...prev, deleted].sort((a, b) => b.updatedAt - a.updatedAt));
                if (wasActive) {
                    skipSaveRef.current = true;
                    setActiveGameId(deleted.id);
                    persistActiveId(deleted.id);
                    showGame(deleted);
                }
                closeToast();
            },
        });
    }, [games, activeGameId, showToast, closeToast, persistGame]);

    // Papelera: partidas borradas que aún se pueden restaurar.
    const [deletedGames, setDeletedGames] = useState<Game[]>([]);
    useEffect(() => {
        let cancelled = false;
        void listDeletedGames().then(list => { if (!cancelled) setDeletedGames(list); }).catch(() => {});
        return () => { cancelled = true; };
    }, [games]);

    const handleRestoreGame = useCallback(async (id: string) => {
        const deleted = deletedGames.find(g => g.id === id);
        if (!deleted) return;
        try {
            // Restaurar es una edición: quita la lápida y sube `rev`.
            const { deletedAt, ...restored } = deleted;
            void deletedAt;
            await saveGame(restored as Game, 'edit');
            setGames(await listGames());
            showToast(`«${deleted.name}» restaurada`);
        } catch {
            showToast('No se pudo restaurar la partida.', undefined, { error: true });
        }
    }, [deletedGames, showToast]);

    const gamesLoaded = games.length > 0;
    // Al cargar, borra para siempre las partidas que llevan más de 30 días en la papelera.
    useEffect(() => {
        if (gamesLoaded) void purgeDeleted();
    }, [gamesLoaded]);

    // Al abrir la pestaña de tablero preparamos el DAWG en segundo plano,
    // así el primer "Mejor jugada" ya lo encuentra listo.
    const warmedRef = useRef(false);
    useEffect(() => {
        if (tab !== 'tablero' || !isWorkerReady || warmedRef.current) return;
        warmedRef.current = true;
        workerRef.current?.postMessage({ type: 'warmupBoard' });
    }, [tab, isWorkerReady]);

    // Cualquier cambio invalida las jugadas ya calculadas.
    useEffect(() => {
        // Una respuesta que ya estuviera calculándose pertenece al estado anterior.
        boardRequestRef.current++;
        setBoardMoves([]);
        setBoardSearched(false);
        setBoardLoading(false);
    }, [board, boardRack, boardBlanks]);

    const handleClear = useCallback(() => {
        searchRequestRef.current++;
        setIsLoading(false);
        setFoundWords([]);
        setHasSearched(false);
        setActiveLettersQuery('');
        setActivePatternQuery('');
    }, []);

    return (
        <div className={`min-h-screen font-sans flex flex-col items-center relative ${tab === 'tablero' ? 'px-2.5 sm:px-4' : 'px-4 sm:px-6 lg:px-8'}`}>
            {/* Ambient light */}
            <div className="ambient fixed inset-0 pointer-events-none z-0 overflow-hidden">
                <div className="absolute -top-[15%] -left-[8%] w-[50vw] h-[50vw] rounded-full bg-[#0a84ff]/25 blur-[120px] animate-float"></div>
                <div className="absolute top-[30%] -right-[12%] w-[45vw] h-[45vw] rounded-full bg-[#5856d6]/25 blur-[130px] animate-float" style={{ animationDelay: '-7s' }}></div>
                <div className="absolute -bottom-[15%] left-[20%] w-[40vw] h-[40vw] rounded-full bg-[#ff375f]/[.12] blur-[140px] animate-float" style={{ animationDelay: '-12s' }}></div>
            </div>

            <div className="w-full max-w-6xl mx-auto z-10 flex flex-col min-h-screen">
                {tab === 'tablero' ? <div className="h-3 sm:h-4" /> : <Header />}

                <main className="flex-grow">
                    <div className={`workspace-bar flex items-center gap-2 ${tab === 'tablero' ? 'mb-3' : 'mb-5'}`} data-tab={tab}>
                        <div className="workspace-nav glass-thick relative flex gap-1 rounded-full p-1 shrink-0 w-full sm:w-auto data-[compact=true]:w-auto" data-compact={tab === 'tablero'}>
                            {([['buscador', 'fa-magnifying-glass', 'Buscador'], ['tablero', 'fa-table-cells-large', 'Tablero']] as const).map(([id, icon, label]) => (
                                <button
                                    key={id}
                                    type="button"
                                    onClick={() => setTab(id)}
                                    aria-pressed={tab === id}
                                    title={label}
                                    className={`focus-ring flex-1 sm:flex-none h-10 px-4 rounded-full text-sm font-semibold transition-all whitespace-nowrap ${
                                        tab === id ? 'segment-on text-white' : 'text-brand-subtle hover:text-white hover:bg-white/[.06]'
                                    }`}
                                >
                                    <i className={`fa-solid ${icon}`} />
                                    {/* En el tablero, con poco ancho, solo icono: el sitio es para la partida. */}
                                    <span className={`ml-2 ${tab === 'tablero' ? 'hidden min-[700px]:inline' : ''}`}>{label}</span>
                                </button>
                            ))}
                        </div>
                        {tab === 'tablero' && games.length > 0 && (
                            <GameSwitcher
                                compact
                                games={games}
                                activeId={activeGameId}
                                onSelect={handleSelectGame}
                                onCreate={handleCreateGame}
                                onRename={handleRenameGame}
                                onDelete={handleDeleteGame}
                                onExport={handleExportGames}
                                onImport={handleImportGames}
                                lastBackupAt={lastBackupAt}
                                storagePersisted={storagePersisted}
                                saveStatus={saveStatus}
                                deletedGames={deletedGames}
                                onRestore={handleRestoreGame}
                            />
                        )}
                    </div>

                    <section aria-label="Panel de tablero" className={`surface edge-light rounded-3xl sm:rounded-4xl ${tab === 'tablero' ? '' : 'hidden'}`}>
                        {/* Sin overflow-hidden: recortaría el dock fijo del atril. */}
                        <div className="p-2.5 sm:p-4">
                            <BoardPanel
                                board={board}
                                rack={boardRack}
                                blanks={boardBlanks}
                                moves={boardMoves}
                                totalMoves={boardTotal}
                                isLoading={boardLoading}
                                isWorkerReady={isWorkerReady}
                                loadError={loadError}
                                hasSearched={boardSearched}
                                onBoardChange={setBoard}
                                onImportBoard={handleImportBoard}
                                onClearGame={handleClearGame}
                                onRackChange={setBoardRack}
                                onBlanksChange={setBoardBlanks}
                                onSolve={handleSolveBoard}
                                onShowToast={showToast}
                                ranking={ranking}
                                onRankingChange={handleRankingChange}
                                autoPick={ranking === 'auto' ? (usedPick ?? autoPick) : null}
                                scores={scores}
                                onScoresChange={handleScoresChange}
                                onMoveApplied={handleMoveApplied}
                                pendingPlay={turnBase.rival === undefined ? null : pendingPlay}
                                onClaimPlay={handleClaimPlay}
                                blockedWords={blockedWords}
                                onBlockWord={handleBlockWord}
                                onUnblockWord={handleUnblockWord}
                                candidateWords={candidateWords}
                                onCollectBoardWords={handleCollectBoardWords}
                                onRemoveCandidate={handleRemoveCandidate}
                                onVerifyMaintenance={handleVerifyMaintenance}
                            />
                        </div>
                    </section>

                    <section aria-label="Buscador de palabras" className={`surface edge-light rounded-4xl overflow-hidden animate-rise ${tab === 'buscador' ? '' : 'hidden'}`}>
                        <div className="p-5 sm:p-7">
                            <div className="search-intro flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pb-5 mb-6 border-b border-white/[.07]">
                                <div>
                                    <p className="text-[11px] font-semibold uppercase tracking-[.14em] text-accent-soft">Resuelve tu turno</p>
                                    <h2 className="text-xl font-bold tracking-tight text-brand-text mt-1">Encuentra palabras en segundos</h2>
                                </div>
                                <div className="flex items-center gap-2 text-xs text-brand-subtle">
                                    <span className="inline-flex items-center justify-center w-7 h-7 rounded-lg bg-emerald-400/15 text-emerald-300"><i className="fa-solid fa-bolt" /></span>
                                    <span>Ordenadas para jugar mejor</span>
                                </div>
                            </div>
                            <WordInput
                                rackLetters={rackLetters}
                                blanks={blanks}
                                boardSlots={boardSlots}
                                parallelMode={parallelMode}
                                onRackChange={setRackLetters}
                                onBlanksChange={setBlanks}
                                onBoardChange={setBoardSlots}
                                onParallelModeChange={setParallelMode}
                                onSearch={handleSearch}
                                onClear={handleClear}
                                isLoading={isLoading}
                                isWorkerReady={isWorkerReady}
                                loadError={loadError}
                            />
                        </div>
                    </section>

                    <div className={tab === 'buscador' ? '' : 'hidden'}>
                    <Results
                        isLoading={isLoading}
                        words={foundWords}
                        hasSearched={hasSearched}
                        lettersQuery={activeLettersQuery}
                        patternQuery={activePatternQuery}
                        searchMode={searchMode}
                        onShowToast={showToast}
                    />
                    </div>
                </main>

                <footer className="w-full text-center py-8 mt-8 text-xs text-brand-subtle/65">
                    <p>Tus partidas se guardan en este aparato. Para pasarlas a otro o no perderlas, usa la copia de seguridad (archivo JSON).</p>
                </footer>
            </div>

            <Toast message={toastMessage} action={toastAction} tone={toastTone} onClose={closeToast} placement={tab === 'tablero' ? 'top' : 'bottom'} />
        </div>
    );
};

export default App;
