// Estrategia automática: elige cómo ordenar las jugadas según cómo va la
// partida, en vez de pedirte que escojas Óptima, Puntos o Defensa a mano.
//
// Solo usa lo que la app sabe de verdad: cuántas fichas quedan por robar y,
// si lo has anotado, el marcador. La regla es la de los jugadores fuertes:
//   · Partida igualada → equity (puntos + buen atril). Al final, defensa.
//   · Vas ganando con holgura → defensa: cierra el tablero, que no remonte.
//   · Vas perdiendo con holgura → puntos: hace falta marcar ya.
//   · Bolsa vacía → puntos: el atril que te quede ya no sirve de nada.

import { MoveRanking } from '../types';

export interface StrategyPick {
    rankBy: MoveRanking;
    /** Etiqueta corta para la fila de jugadas; la estrategia ya se ve marcada. */
    short: string;
    /** Explicación completa (tooltip y lectores de pantalla). */
    reason: string;
}

/** Diferencia a partir de la cual una partida deja de estar igualada. */
const CLEAR_LEAD = 35;
/** Diferencia que ya decide cómo jugar desde el principio. */
const BIG_LEAD = 80;
/** Fichas en la bolsa por debajo de las cuales empieza el final. */
const ENDGAME_BAG = 20;
/** Sin marcador, solo se defiende ya muy al final. */
const BLIND_ENDGAME_BAG = 14;

const signed = (n: number) => (n > 0 ? `+${n}` : `${n}`);

export const pickStrategy = (bagSize: number, myScore?: number, rivalScore?: number): StrategyPick => {
    if (bagSize <= 0) {
        return {
            rankBy: 'score',
            short: 'Bolsa vacía',
            reason: 'La bolsa está vacía: ya no robas, así que el atril que te quede no vale nada. Solo cuentan los puntos.',
        };
    }

    if (myScore === undefined || rivalScore === undefined) {
        if (bagSize <= BLIND_ENDGAME_BAG) {
            return {
                rankBy: 'defensa',
                short: 'Final de partida',
                reason: `Quedan ${bagSize} fichas en la bolsa: se simula qué le dejas al rival. Anota el marcador para afinar la elección.`,
            };
        }
        return {
            rankBy: 'equity',
            short: 'Sin marcador',
            reason: 'Puntos más el valor del atril que te queda. Anota el marcador y la estrategia se adaptará a cómo va la partida.',
        };
    }

    const diff = myScore - rivalScore;

    if (diff >= BIG_LEAD || (diff >= CLEAR_LEAD && bagSize <= 40)) {
        return {
            rankBy: 'defensa',
            short: `Vas ${signed(diff)}`,
            reason: `Vas ganando por ${diff}: conviene cerrar el tablero para que el rival no remonte. Se descuenta lo que le dejas marcar.`,
        };
    }

    if (diff <= -BIG_LEAD || (diff <= -CLEAR_LEAD && bagSize <= 50)) {
        return {
            rankBy: 'score',
            short: `Vas ${signed(diff)}`,
            reason: `Vas perdiendo por ${-diff}: hacen falta puntos ya, aunque te quedes con peor atril o abras el tablero.`,
        };
    }

    if (bagSize <= ENDGAME_BAG) {
        return {
            rankBy: 'defensa',
            short: `Parejo ${signed(diff)} · final`,
            reason: `Partida igualada (${signed(diff)}) y quedan ${bagSize} fichas en la bolsa: cada casilla que le abras al rival puede decidirla.`,
        };
    }

    return {
        rankBy: 'equity',
        short: `Parejo ${signed(diff)}`,
        reason: `Partida igualada (${signed(diff)}): puntos más un buen atril para los próximos turnos, que es lo que hace ganar a la larga.`,
    };
};
