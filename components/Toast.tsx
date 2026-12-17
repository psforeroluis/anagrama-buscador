import React from 'react';

export interface ToastAction {
    label: string;
    icon?: string;
    onClick: () => void;
}

interface ToastProps {
    message: string | null;
    action?: ToastAction | null;
    /** `error` usa `role="alert"` (se anuncia al momento); el resto, `role="status"`. */
    tone?: 'info' | 'error';
    onClose: () => void;
    /** Arriba en el tablero: abajo taparía el atril y las jugadas. */
    placement?: 'top' | 'bottom';
}

const Toast: React.FC<ToastProps> = ({ message, action, tone = 'info', onClose, placement = 'bottom' }) => {
    if (!message) return null;

    return (
        // Centrado con flex y no con translate: la animación de entrada usa
        // `transform` y, al terminar, pisaba el -translate-x y lo descentraba.
        <div className={`fixed inset-x-0 z-50 flex justify-center px-4 pointer-events-none ${placement === 'top' ? 'top-3' : 'bottom-7'}`} role={tone === 'error' ? 'alert' : 'status'} aria-live={tone === 'error' ? 'assertive' : 'polite'}>
            <div className="pointer-events-auto animate-rise max-w-[min(560px,100%)] surface edge-light rounded-2xl px-5 py-3 shadow-[0_16px_40px_-20px_rgba(0,0,0,.6)] flex items-center gap-3 text-sm">
                <i className={tone === 'error' ? 'fa-solid fa-triangle-exclamation text-red-300' : 'fa-solid fa-circle-check text-aqua'}></i>
                <span className="font-medium text-brand-text">{message}</span>
                {action && (
                    <button
                        onClick={action.onClick}
                        className="focus-ring ml-1 shrink-0 rounded-lg px-2.5 py-1 bg-accent/20 text-accent-soft font-semibold hover:bg-accent/30 hover:text-white transition-colors"
                    >
                        {action.icon && <i className={`fa-solid ${action.icon} mr-1.5`} />}
                        {action.label}
                    </button>
                )}
                <button
                    onClick={onClose}
                    className="focus-ring ml-1 text-brand-subtle hover:text-white transition-colors"
                    aria-label="Cerrar"
                >
                    <i className="fa-solid fa-xmark"></i>
                </button>
            </div>
        </div>
    );
};

export default Toast;
