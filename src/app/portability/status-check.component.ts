import { Component, computed, inject, input, OnInit, signal } from '@angular/core';
import { PortabilityService, PortStatus, portabilityError } from './portability.service';
import { onlyDigits } from './digits';

const STATES: Record<string, string> = {
  NipRequestSent: 'Código NIP solicitado',
  NipSent: 'Código NIP enviado',
  PortInRequested: 'Portabilidad solicitada',
  PortInAbdAccepted: 'Portabilidad aceptada',
  PortInAbdRejected: 'Portabilidad rechazada',
  PortOutRequestReceived: 'Solicitud recibida por tu operador actual',
  PortOutWaitingForApproval: 'Esperando la aprobación de tu operador actual',
  PortReadyForScheduling: 'Lista para programar',
  PortScheduled: 'Portabilidad programada',
  PortReadyForExecution: 'Lista para hacerse',
  PortExecuting: 'Estamos trayendo tu número',
  PortSuccessful: '¡Tu número ya está en DIRECTV!',
  PortFailed: 'No se pudo hacer la portabilidad',
};

// Why it was rejected, for the reasons a customer can do something about.
const REASONS: Record<string, string> = {
  REC01ABD01: 'El código NIP venció. Pide uno nuevo y vuelve a solicitar la portabilidad.',
  REC01ABD02: 'El código NIP no es el que te llegó. Revísalo y vuelve a solicitar la portabilidad.',
  REC01ABD03: 'Tu número ya tiene otra portabilidad en curso.',
  REC01ABD04: 'Tu número ya está en DIRECTV.',
  REC01ABD08: 'Tu número no tiene un código NIP. Pide uno nuevo y vuelve a solicitar la portabilidad.',
  REC01PRT01: 'Los datos del titular no son los que tiene tu operador actual.',
  REC01PRT02: 'Tu operador actual tiene el número reportado como perdido o robado.',
  REC01PRT03: 'Tu operador actual tiene el número desactivado.',
  REC01PRT04: 'Tu operador actual tiene el número suspendido por falta de pago.',
  REC01PRT05: 'Tu operador actual tiene el número desactivado.',
  REC01PRT06: 'Tu operador actual tiene el número suspendido.',
  REC01PRT09: 'El número no ha tenido actividad en tu operador actual.',
};

/** "Consultar portabilidad": how a port-in is going, by the DIRECTV number and its owner's ID card. */
@Component({
  selector: 'dtv-status-check',
  standalone: true,
  templateUrl: './status-check.component.html',
  styleUrl: './status-check.component.scss',
})
export class StatusCheckComponent implements OnInit {
  private service = inject(PortabilityService);

  /** The DIRECTV number, when a port-in was just requested. */
  initial = input('');

  number = signal('');
  documentId = signal('');
  touched = signal(false);
  loading = signal(false);
  error = signal('');
  status = signal<PortStatus | null>(null);

  readonly numberOk = computed(() => /^3[0-9]{9}$/.test(this.number()));
  readonly documentOk = computed(() => /^[0-9]{5,15}$/.test(this.documentId()));

  readonly result = computed(() => {
    const status = this.status();
    if (!status) return null;
    if (!status.state) {
      return { tone: 'none', icon: 'info', title: 'Sin portabilidad en proceso', text: 'No hay ninguna portabilidad en proceso para esa línea.', date: '' };
    }
    const tone = status.state === 'PortSuccessful' ? 'done'
      : ['PortFailed', 'PortInAbdRejected'].includes(status.state) ? 'failed' : 'progress';
    return {
      tone,
      icon: { done: 'check_circle', failed: 'error', progress: 'sync' }[tone],
      title: STATES[status.state] ?? 'Portabilidad en proceso',
      text: tone === 'done' ? '' : REASONS[status.errorCode ?? '']
        ?? (tone === 'failed' ? 'Comunícate con la línea de atención 01 8000 423 690 para saber qué pasó.' : ''),
      date: tone === 'progress' ? shortDate(status.portingDate) : '',
    };
  });

  ngOnInit(): void {
    this.number.set(this.initial());
  }

  onNumber(field: HTMLInputElement): void {
    this.number.set(onlyDigits(field, 10, 'phone'));
  }

  onDocument(field: HTMLInputElement): void {
    this.documentId.set(onlyDigits(field, 15));
  }

  async submit(): Promise<void> {
    this.touched.set(true);
    this.error.set('');
    this.status.set(null);
    if (!this.numberOk() || !this.documentOk()) return;

    this.loading.set(true);
    try {
      this.status.set(await this.service.status(this.number(), this.documentId()));
    } catch (error: any) {
      this.error.set(error?.status >= 500 || !error?.status
        ? 'No pudimos consultar tu portabilidad en este momento. Intenta de nuevo en unos minutos.'
        : portabilityError(error));
    } finally {
      this.loading.set(false);
    }
  }
}

/** "4 de diciembre de 2026", or '' when there's no valid date. */
function shortDate(value: string | null): string {
  const date = value ? new Date(value) : null;
  if (!date || isNaN(date.getTime())) return '';
  return date.toLocaleDateString('es-CO', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'America/Bogota' });
}
