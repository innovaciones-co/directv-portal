import { HttpClient } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { ConfigService } from '../services/config.service';

/** The ID card the holder types: TransUnion checks it; nothing personal comes back. */
export interface DocumentData {
  documentType: 'ID' | 'foreignID' | '';
  documentId: string;
  issueDate: string; // yyyy-mm-dd
}

/** A plan a new SIM can start with (its first one has no cost). code: the platform's tariff id. */
export interface StartPlan {
  code: string;
  name: string;
  data: string;
  price: string;
}

/** The same list the backend accepts (directv-server lib/plans.js). */
export const START_PLANS: StartPlan[] = [
  { code: '111003', name: 'DIRECTV MOBILE 55GB', data: '55 GB', price: '$39.900' },
  { code: '111002', name: 'DIRECTV MOBILE 110GB', data: '110 GB', price: '$59.700' },
  { code: '111005', name: 'DIRECTV MOBILE 150GB', data: '150 GB', price: '$99.900' },
];

const GENERIC_ERROR = 'No pudimos activar tu SIM en este momento. Intenta de nuevo en unos minutos o comunícate con la línea de atención 01 8000 423 690.';

/** A customer-facing message for a failed call: the backend's own when it wrote one for them. */
export function activationError(error: any): string {
  const body = error?.error;
  const known = ['SIM_NOT_VALID', 'SIM_NOT_FOUND', 'SIM_ALREADY_ACTIVE', 'LINE_LOCKED', 'TOO_MANY_ATTEMPTS',
    'ACTIVATION_PASS_REQUIRED', 'ACTIVATION_PASS_EXPIRED', 'DOCUMENT_NOT_VERIFIED', 'IDENTITY_CHECK_UNAVAILABLE',
    'PLAN_ALREADY_USED', 'PLAN_NOT_ACTIVATED'];
  if (known.includes(body?.code) && typeof body?.message === 'string') return body.message;
  // Field checks (400) also come with a message meant for the customer.
  if (error?.status === 400 && typeof body?.message === 'string') return body.message;
  return GENERIC_ERROR;
}

/** Whether the activation pass is there and still has a few minutes left. */
export function activationPassValid(pass: string | null | undefined): boolean {
  if (!pass) return false;
  try {
    const payload = JSON.parse(atob(pass.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    return typeof payload.exp === 'number' && payload.exp * 1000 > Date.now() + 2 * 60 * 1000;
  } catch {
    return false;
  }
}

/** The DIRECTV backend's activation calls (/api-dtv/activation/...). */
@Injectable({ providedIn: 'root' })
export class ActivationService {
  private http = inject(HttpClient);
  private api = `${inject(ConfigService).apiBaseUrl}/api-dtv/activation`;

  /** Serial + PUK → the activation pass. Throws when they don't match or the SIM was activated. */
  async validateSim(iccid: string, puk: string): Promise<string> {
    const response = await firstValueFrom(this.http.post<any>(`${this.api}/validateSim`, { iccid, puk }));
    if (!response?.activationPass) throw { error: { message: GENERIC_ERROR } };
    return response.activationPass;
  }

  /** The ID card checked with TransUnion → a new pass (with the holder's data sealed in it). */
  async verifyDocument(activationPass: string, document: DocumentData): Promise<string> {
    const response = await firstValueFrom(this.http.post<any>(`${this.api}/verifyDocument`, { activationPass, ...document }));
    if (!response?.verified || !response?.activationPass) throw { error: { message: GENERIC_ERROR } };
    return response.activationPass;
  }

  /** Activates the SIM with the chosen plan. Throws on failure (PLAN_NOT_ACTIVATED: SIM active, plan not). */
  async activate(activationPass: string, planCode: string): Promise<void> {
    const response = await firstValueFrom(this.http.put<any>(`${this.api}/activate`, { activationPass, planCode, consent: true }));
    if (response?.responseCode != null && Number(response.responseCode) !== 0) throw response;
  }

  /** The number the line got (10 digits, without 57), or null while it isn't assigned yet. */
  async number(activationPass: string): Promise<string | null> {
    const response = await firstValueFrom(this.http.post<any>(`${this.api}/number`, { activationPass }));
    const msisdn = String(response?.msisdn ?? '').replace(/\D/g, '');
    return msisdn.length >= 10 ? msisdn.slice(-10) : null;
  }
}
