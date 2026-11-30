import { Component, computed, DestroyRef, effect, inject, PLATFORM_ID, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { RouterLink } from '@angular/router';
import { ActivationService, HolderData, activationError, activationPassValid } from './activation.service';
import { COLOMBIA_STATES } from './colombia';
import { formatPhone, onlyDigits } from '../portability/digits';

// Progress, so reloading or leaving the page loses nothing. Per tab (sessionStorage). The PUK is
// never kept: once proved, the backend's pass stands for it.
const DRAFT_KEY = 'dtv.activation';

interface Draft {
  step: number;
  pass: string | null;
  simDigits: string;       // last 4 of the serial, to start a port-in from the success screen
  holder: HolderData;
}

const EMPTY_HOLDER: HolderData = {
  givenName: '', familyName: '', documentType: 'ID', documentId: '', email: '',
  state: '', city: '', line1: '', consent: false,
};

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/** "Activa tu SIM DIRECTV": serial + PUK, the holder's data, then the new number. */
@Component({
  selector: 'app-activation',
  standalone: true,
  imports: [RouterLink],
  templateUrl: './activation.component.html',
  styleUrl: './activation.component.scss',
  // The draft is read in the browser only: the server's (empty) first step isn't reused.
  host: { ngSkipHydration: 'true' },
})
export class ActivationComponent {
  private service = inject(ActivationService);
  private browser = isPlatformBrowser(inject(PLATFORM_ID));

  readonly steps = ['Tu SIM', 'Tus datos', '¡Lista!'];
  readonly states = COLOMBIA_STATES;
  readonly documentTypes = [
    { label: 'Cédula de ciudadanía', value: 'ID' as const },
    { label: 'Cédula de extranjería', value: 'foreignID' as const },
  ];

  step = signal(0);
  pass = signal<string | null>(null);
  simDigits = signal('');
  holder = signal<HolderData>({ ...EMPTY_HOLDER });

  // Step 1
  iccid = signal('');
  puk = signal('');
  simTouched = signal(false);
  readonly iccidOk = computed(() => /^89\d{17,18}$/.test(this.iccid()));
  readonly pukOk = computed(() => /^\d{8}$/.test(this.puk()));

  // Step 2
  dataTouched = signal(false);

  loading = signal(false);
  error = signal('');

  // Step 3: the number, once the platform assigns it.
  number = signal<string | null>(null);
  numberPending = signal(false);
  readonly numberLabel = computed(() => (this.number() ? formatPhone(this.number()!) : ''));

  private pollTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    this.restore();
    effect(() => {
      const draft: Draft = { step: this.step(), pass: this.pass(), simDigits: this.simDigits(), holder: this.holder() };
      if (!this.browser) return;
      try { sessionStorage.setItem(DRAFT_KEY, JSON.stringify(draft)); } catch { /* no storage (private mode) */ }
    });
    inject(DestroyRef).onDestroy(() => this.stopPolling());
  }

  // ---------- Step 1: serial + PUK
  onIccid(field: HTMLInputElement): void {
    this.iccid.set(onlyDigits(field, 20));
    this.error.set('');
  }

  onPuk(field: HTMLInputElement): void {
    this.puk.set(onlyDigits(field, 8));
    this.error.set('');
  }

  async validateSim(): Promise<void> {
    this.simTouched.set(true);
    this.error.set('');
    if (!this.iccidOk() || !this.pukOk()) return;

    this.loading.set(true);
    try {
      const pass = await this.service.validateSim(this.iccid(), this.puk());
      this.pass.set(pass);
      this.simDigits.set(this.iccid().slice(-4));
      this.puk.set('');
      this.goTo(1);
    } catch (error) {
      this.error.set(activationError(error));
    } finally {
      this.loading.set(false);
    }
  }

  // ---------- Step 2: the holder's data
  set<K extends keyof HolderData>(key: K, value: HolderData[K]): void {
    this.holder.update(holder => ({ ...holder, [key]: value }));
  }

  onDocumentId(field: HTMLInputElement): void {
    this.set('documentId', onlyDigits(field, 12));
  }

  invalid(key: keyof HolderData): boolean {
    if (!this.dataTouched()) return false;
    const h = this.holder();
    switch (key) {
      case 'givenName': return h.givenName.trim().length < 2;
      case 'familyName': return h.familyName.trim().length < 2;
      case 'documentType': return !h.documentType;
      case 'documentId': return !/^\d{5,12}$/.test(h.documentId);
      case 'email': return !EMAIL.test(h.email.trim());
      case 'state': return !h.state;
      case 'city': return h.city.trim().length < 2;
      case 'line1': return h.line1.trim().length < 5;
      case 'consent': return !h.consent;
      default: return false;
    }
  }

  async activate(): Promise<void> {
    this.dataTouched.set(true);
    this.error.set('');
    const fields: (keyof HolderData)[] = ['givenName', 'familyName', 'documentType', 'documentId', 'email', 'state', 'city', 'line1', 'consent'];
    if (fields.some(field => this.invalid(field))) return;

    const pass = this.pass();
    if (!activationPassValid(pass)) {
      this.error.set('Tu validación venció. Vuelve al paso anterior y valida de nuevo el serial y el PUK de tu SIM.');
      return;
    }

    this.loading.set(true);
    try {
      await this.service.activate(pass!, this.holder());
      this.goTo(2);
      this.fetchNumber();
    } catch (error) {
      this.error.set(activationError(error));
    } finally {
      this.loading.set(false);
    }
  }

  // ---------- Step 3: the number (it can take a moment to be assigned)
  private async fetchNumber(attempt = 0): Promise<void> {
    const pass = this.pass();
    if (!this.browser || !pass) return;
    this.numberPending.set(true);
    try {
      const number = await this.service.number(pass);
      if (number) {
        this.number.set(number);
        this.numberPending.set(false);
        return;
      }
    } catch { /* try again below */ }
    if (attempt < 10) {
      this.pollTimer = setTimeout(() => this.fetchNumber(attempt + 1), 3000);
    } else {
      this.numberPending.set(false);
    }
  }

  private stopPolling(): void {
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
  }

  /** For "Trae tu número": the port-in starts with this line's number and serial digits. */
  readonly portabilityStart = computed(() => ({ directvNumber: this.number() ?? undefined, simDigits: this.simDigits() }));

  activateAnother(): void {
    this.stopPolling();
    try { sessionStorage.removeItem(DRAFT_KEY); } catch { /* no storage */ }
    this.pass.set(null);
    this.simDigits.set('');
    this.holder.set({ ...EMPTY_HOLDER });
    this.iccid.set('');
    this.puk.set('');
    this.simTouched.set(false);
    this.dataTouched.set(false);
    this.number.set(null);
    this.error.set('');
    this.goTo(0);
  }

  back(): void {
    this.error.set('');
    this.goTo(0);
  }

  private goTo(step: number): void {
    this.step.set(step);
    if (this.browser) document.getElementById('activacion')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  private restore(): void {
    if (!this.browser) return;
    let draft: Draft | null = null;
    try { draft = JSON.parse(sessionStorage.getItem(DRAFT_KEY) ?? 'null'); } catch { return; }
    if (!draft) return;
    this.holder.set({ ...EMPTY_HOLDER, ...draft.holder });
    this.simDigits.set(draft.simDigits ?? '');
    if (draft.step === 2 && draft.pass) {
      // Already activated: show the number again.
      this.pass.set(draft.pass);
      this.step.set(2);
      this.fetchNumber();
    } else if (draft.step === 1 && activationPassValid(draft.pass)) {
      this.pass.set(draft.pass);
      this.step.set(1);
    }
  }
}
