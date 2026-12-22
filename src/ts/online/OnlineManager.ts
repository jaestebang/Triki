import type PeerType from 'peerjs';
import type { DataConnection } from 'peerjs';

const PeerCtor = (window as unknown as { Peer: typeof PeerType }).Peer;

export type OnlineStatus = 'disconnected' | 'waiting' | 'connecting' | 'connected' | 'error';

export interface SerializedFicha {
    id: number;
    x: number;
    y: number;
    xi: number;
    yi: number;
    c: string | null;
}

export interface SerializedGameState {
    turnoActual: number;
    modoEliminar: boolean;
    eliminacionesPendientes: number;
    trikisRealizadosGlobal: number[];
    historialTrikis: { id: number; casillas: string[]; jugadorCodigo: number }[];
    juegoTerminado: boolean;
    mensaje: string;
    j1: { fichas: SerializedFicha[]; fichasColocadas: number; trikis: number[] };
    j2: { fichas: SerializedFicha[]; fichasColocadas: number; trikis: number[] };
}

export type NetworkMessage =
    | { type: 'MOVE'; player: 1 | 2; fichaId: number; targetBoxId: string }
    | { type: 'ELIMINATE'; player: 1 | 2; targetFichaId: number }
    | { type: 'RESTART' }
    | { type: 'SYNC_STATE'; state: SerializedGameState };

const ROOM_PREFIX = 'TRIKI-';

function generateRoomCode(): string {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = '';
    for (let i = 0; i < 4; i++) {
        code += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return `${ROOM_PREFIX}${code}`;
}

export class OnlineManager {
    private peer: PeerType | null = null;
    private conn: DataConnection | null = null;

    public mode: 'local' | 'online' = 'local';
    public localPlayer: 1 | 2 = 1;
    public roomId: string = '';
    public status: OnlineStatus = 'disconnected';
    private retryTimer: number | undefined;
    private retryCount: number = 0;

    private onStatusChange?: (status: OnlineStatus, message?: string) => void;
    private onMessage?: (msg: NetworkMessage) => void;

    constructor(
        onStatusChange?: (status: OnlineStatus, message?: string) => void,
        onMessage?: (msg: NetworkMessage) => void
    ) {
        this.onStatusChange = onStatusChange;
        this.onMessage = onMessage;
    }

    public isOnline(): boolean {
        return this.mode === 'online' && this.status === 'connected';
    }

    public isMyTurn(turnoActual: number): boolean {
        if (this.mode === 'local') return true;
        return this.status === 'connected' && this.localPlayer === turnoActual;
    }

    private setStatus(status: OnlineStatus, message?: string): void {
        this.status = status;
        this.onStatusChange?.(status, message);
    }

    public createRoom(existingRoomId?: string): void {
        this.disconnect();
        this.mode = 'online';
        this.localPlayer = 1;
        this.roomId = existingRoomId || generateRoomCode();
        this.setStatus('waiting', `Creando sala ${this.roomId}...`);

        this.peer = new PeerCtor(this.roomId);

        this.peer.on('open', (id) => {
            this.roomId = id;
            this.setStatus('waiting', `Sala lista: ${id}. Esperando al Jugador 2...`);
        });

        this.peer.on('connection', (conn) => {
            // Si había una conexión anterior (ej. Jugador 2 recargó la página), cerrarla y aceptar la nueva
            if (this.conn) {
                const oldConn = this.conn;
                this.conn = null;
                oldConn.close();
            }
            this.setupConnection(conn);
        });

        this.peer.on('error', (err) => {
            console.error('PeerJS error (host):', err);
            const retryable = ['unavailable-id', 'network', 'socket-error', 'server-error'];
            if (retryable.includes(err.type) && this.retryCount < 10) {
                this.retryCount++;
                this.setStatus('waiting', `Reconectando sala ${this.roomId} (${this.retryCount}/10)...`);
                this.retryTimer = window.setTimeout(() => this.createRoom(this.roomId), 2000);
                return;
            }
            this.setStatus('error', `Error de conexión: ${err.type || err.message}`);
        });
    }

    public joinRoom(rawCode: string): void {
        const code = rawCode.trim().toUpperCase();
        if (!code) {
            this.setStatus('error', 'Ingresa un código de sala válido.');
            return;
        }
        const targetId = code.startsWith(ROOM_PREFIX) ? code : `${ROOM_PREFIX}${code}`;

        this.disconnect();
        this.mode = 'online';
        this.localPlayer = 2;
        this.roomId = targetId;
        this.setStatus('connecting', `Conectando a ${targetId}...`);

        this.peer = new PeerCtor();

        this.peer.on('open', () => {
            if (!this.peer) return;
            const conn = this.peer.connect(targetId, { reliable: true });
            this.setupConnection(conn);
        });

        this.peer.on('error', (err) => {
            console.error('PeerJS error (guest):', err);
            const retryable = ['peer-unavailable', 'network', 'socket-error', 'server-error'];
            if (retryable.includes(err.type) && this.retryCount < 10) {
                this.retryCount++;
                this.setStatus('connecting', `Esperando a la sala ${targetId} (${this.retryCount}/10)...`);
                this.retryTimer = window.setTimeout(() => this.joinRoom(targetId), 2000);
                return;
            }
            this.setStatus('error', `No se pudo conectar a ${targetId}. Verifica el código.`);
        });
    }

    private setupConnection(conn: DataConnection): void {
        this.conn = conn;

        conn.on('open', () => {
            this.retryCount = 0;
            this.setStatus('connected', `Conectado como Jugador ${this.localPlayer}`);
        });

        conn.on('data', (data) => {
            console.log('[Online] Received:', data);
            if (data && typeof data === 'object' && 'type' in data) {
                this.onMessage?.(data as NetworkMessage);
            }
        });

        conn.on('close', () => {
            // Ignorar si ya fue reemplazada por una nueva conexión
            if (this.conn !== conn) return;
            if (this.mode === 'online' && this.roomId) {
                if (this.localPlayer === 2) {
                    this.setStatus('connecting', `Conexión perdida. Reconectando a ${this.roomId}...`);
                    this.retryTimer = window.setTimeout(() => this.joinRoom(this.roomId), 2000);
                } else {
                    this.setStatus('waiting', `Jugador 2 desconectado. Esperando reconexión en ${this.roomId}...`);
                }
            } else {
                this.setStatus('disconnected', 'El otro jugador se desconectó.');
                this.mode = 'local';
            }
        });

        conn.on('error', (err) => {
            console.error('Connection error:', err);
            this.setStatus('error', 'Error en la conexión con el oponente.');
        });
    }

    public send(msg: NetworkMessage): void {
        if (this.conn && this.conn.open) {
            console.log('[Online] Sending:', msg);
            this.conn.send(msg);
        }
    }

    /** Destruye solo el Peer sin borrar el estado de sesión (útil en beforeunload) */
    public destroyPeerOnly(): void {
        if (this.peer) {
            this.peer.destroy();
            this.peer = null;
        }
    }

    public disconnect(): void {
        if (this.retryTimer !== undefined) {
            window.clearTimeout(this.retryTimer);
            this.retryTimer = undefined;
        }
        this.retryCount = 0;
        if (this.conn) {
            this.conn.close();
            this.conn = null;
        }
        if (this.peer) {
            this.peer.destroy();
            this.peer = null;
        }
        this.mode = 'local';
        this.roomId = '';
        this.setStatus('disconnected');
    }
}
