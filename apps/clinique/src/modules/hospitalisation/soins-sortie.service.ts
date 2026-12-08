import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, MoreThan, Repository } from 'typeorm';
import { buildInternalAuthHeader } from '../../common/internal-auth.util';
import { API_BASE_URL } from '../../config/accueil-api.config';
import { HospitalisationEpisodeEntity, StatutHospitalisation } from '../../domain/entities/hospitalisation-episode.entity';

const UNE_MINUTE = 60_000;
const UN_JOUR = 24 * 60 * UNE_MINUTE;
// Un transfert interne n'arrête jamais les soins, même refusé.
const SORTIES = [StatutHospitalisation.SORTIE, StatutHospitalisation.DECEDE, StatutHospitalisation.EVADE];
const EN_COURS = [StatutHospitalisation.ADMIS, StatutHospitalisation.EN_COURS];

/**
 * Sortie définitive : demande à prescription_back d'arrêter les soins planifiés
 * du séjour. Un contrôle horaire reprend les sorties récentes (service
 * injoignable) ; au démarrage il reprend celles des 30 derniers jours.
 */
@Injectable()
export class SoinsSortieService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(SoinsSortieService.name);
  private readonly minuteries: NodeJS.Timeout[] = [];

  constructor(
    @InjectRepository(HospitalisationEpisodeEntity)
    private readonly sejours: Repository<HospitalisationEpisodeEntity>,
  ) {}

  onApplicationBootstrap() {
    this.minuteries.push(
      setTimeout(() => void this.reprendre(30 * UN_JOUR), 3 * UNE_MINUTE),
      setInterval(() => void this.reprendre(2 * UN_JOUR), 60 * UNE_MINUTE),
    );
    this.minuteries.forEach((m) => m.unref());
  }

  onModuleDestroy() {
    this.minuteries.forEach((m) => clearTimeout(m));
  }

  /** Après une sortie. Ne lève jamais d'erreur, ne doit pas être attendu. */
  async apresSortie(sejour: HospitalisationEpisodeEntity): Promise<void> {
    if (SORTIES.includes(sejour.statut)) await this.arreter([sejour], new Date());
  }

  /** Nouveau séjour : ce qui restait du précédent s'arrête tout de suite. */
  async apresAdmission(patientId: string, chuId: string): Promise<void> {
    await this.reprendre(2 * UN_JOUR, { patientId, chuId });
  }

  private async reprendre(periodeMs: number, patient: { patientId?: string; chuId?: string } = {}): Promise<void> {
    try {
      const sortis = await this.sejours.find({
        where: { ...patient, statut: In(SORTIES), updatedAt: MoreThan(new Date(Date.now() - periodeMs)) },
      });
      await this.arreter(sortis);
    } catch (e) {
      this.logger.warn(`Arrêt des soins après sortie : ${(e as Error).message}`);
    }
  }

  private async arreter(sortis: HospitalisationEpisodeEntity[], instant?: Date): Promise<void> {
    if (!sortis.length) return;
    try {
      const actifs = await this.sejours.find({
        where: { patientId: In([...new Set(sortis.map((s) => s.patientId))]), statut: In(EN_COURS) },
      });
      const sorties = sortis.flatMap((s) => {
        // La date de sortie est saisie : jamais après l'enregistrement.
        const avant = instant ?? new Date(Math.min(s.dateSortie?.getTime() ?? Infinity, s.updatedAt.getTime()));
        const autres = actifs.filter((a) => a.patientId === s.patientId && a.chuId === s.chuId);
        // Encore hospitalisé ailleurs à ce moment-là : ses soins continuent.
        if (autres.some((a) => a.dateAdmission.getTime() <= avant.getTime())) return [];
        return [{
          patientId: s.patientId,
          chuId: s.chuId,
          avant: avant.toISOString(),
          garderNonEnvoyees: !autres.length && Date.now() - avant.getTime() < UN_JOUR,
        }];
      });
      if (!sorties.length) return;
      const r = await fetch(`${API_BASE_URL}/prescriptions/prises/sorties`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...buildInternalAuthHeader() },
        body: JSON.stringify({ sorties }),
        signal: AbortSignal.timeout(2 * UNE_MINUTE),
      });
      if (!r.ok) throw new Error(`Prescriptions HTTP ${r.status}`);
    } catch (e) {
      this.logger.warn(`Arrêt des soins à reprendre au prochain contrôle : ${(e as Error).message}`);
    }
  }
}
