import React from 'react';
import type { SyncStatus } from '../services/sync/syncEngine';

interface SyncStatusChipProps {
    saveStatus: 'saved' | 'saving' | 'error';
    syncEnabled: boolean;
    syncStatus: SyncStatus;
    syncLabel: string;
    onOpen: () => void;
    /** Solo iconos, para la barra compacta del tablero; el texto va en el título. */
    compact?: boolean;
}

const SAVE_TEXT = {
    saved: 'Guardado en este aparato',
    saving: 'Guardando…',
    error: 'Error al guardar: descarga una copia',
} as const;

/** Estado de guardado local y de sincronización, por separado, junto a la lista de partidas. */
const SyncStatusChip: React.FC<SyncStatusChipProps> = ({ saveStatus, syncEnabled, syncStatus, syncLabel, onOpen, compact }) => {
    const bad = syncStatus === 'error' || syncStatus === 'tokenRejected';
    if (compact) {
        return (
            <button
                type="button"
                onClick={onOpen}
                role="status"
                className={`focus-ring shrink-0 w-12 h-12 rounded-full glass-thick relative flex items-center justify-center transition-colors ${
                    bad || saveStatus === 'error' ? 'text-red-300' : syncEnabled ? 'text-[#34c759] hover:text-white' : 'text-brand-subtle/80 hover:text-accent-soft'
                }`}
                title={`${SAVE_TEXT[saveStatus]} · ${syncLabel}`}
                aria-label={`${SAVE_TEXT[saveStatus]}. ${syncLabel}. Abrir la sincronización`}
            >
                <i className={`fa-solid ${bad || saveStatus === 'error' ? 'fa-triangle-exclamation' : syncEnabled ? 'fa-cloud' : 'fa-arrows-rotate'} ${syncStatus === 'syncing' && syncEnabled ? 'animate-pulse' : ''}`} />
            </button>
        );
    }
    return (
        <button
            type="button"
            onClick={onOpen}
            role="status"
            className="focus-ring text-left text-brand-subtle/80 hover:text-accent-soft transition-colors"
            title="Abrir la sincronización entre aparatos"
        >
            <span className={saveStatus === 'error' ? 'text-red-300' : ''}>
                <i className={`fa-solid ${saveStatus === 'error' ? 'fa-triangle-exclamation' : 'fa-floppy-disk'} mr-1.5`} />
                {SAVE_TEXT[saveStatus]}
            </span>
            <span aria-hidden="true" className="mx-2 opacity-40">·</span>
            <span className={bad ? 'text-red-300' : ''}>
                <i className={`fa-solid ${bad ? 'fa-triangle-exclamation' : 'fa-arrows-rotate'} mr-1.5 ${syncStatus === 'syncing' && syncEnabled ? 'animate-spin' : ''}`} />
                {syncLabel}
            </span>
        </button>
    );
};

export default SyncStatusChip;
