import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, LessThanOrEqual, MoreThan, Repository } from 'typeorm';
import { buildInternalAuthHeader } from '../../common/internal-auth.util';
import { API_BASE_URL } from '../../config/accueil-api.config';
import { HospitalisationEpisodeEntity, StatutHospitalisation } from '../../domain/entities/hospitalisation-episode.entity';
import { AvisEntity, StatutAvis } from '../../domain/entities/avis.entity';

const UNE_MINUTE = 60_000;
const UN_JOUR = 24 * 60 * UNE_MINUTE;
// Un transfert interne n'arrête jamais les soins, même refusé.
const SORTIES = [StatutHospitalisation.SORTIE, StatutHospitalisation.DECEDE, StatutHospitalisation.EVADE];
const EN_COURS = [StatutHospitalisation.ADMIS, StatutHospitalisation.EN_COURS];
// Avis restés sans réponse : clôturés à la sortie définitive (décision du docteur, 13/12).
const AVIS_SANS_REPONSE = [StatutAvis.EN_ATTENTE, StatutAvis.CONSULTEE, StatutAvis.PRISE_EN_CHARGE];

/**
 * Sortie définitive : demande à prescription_back d'arrêter les soins planifiés
 * du séjour et clôture les demandes d'avis restées sans réponse. Un contrôle horaire reprend les sorties récentes (service
 * injoignable) ; au démarrage il reprend celles des 30 derniers jours.
 */
@Injectable()
export class SoinsSortieService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(SoinsSortieService.name);
  private readonly minuteries: NodeJS.Timeout[] = [];

  constructor(
    @InjectRepository(HospitalisationEpisodeEntity)
    private readonly sejours: Repository<HospitalisationEpisodeEntity>,
    @InjectRepository(AvisEntity)
    private readonly avis: Repository<AvisEntity>,
  ) {}

  onApplicationBootstrap() {
    this.minuteries.push(
      setTimeout(() => void this.reprendre(30 * UN_JOUR), 3 * UNE_MINUTE),
      // Avis : toutes les sorties passées, une fois au démarrage.
      setTimeout(() => void this.reprendre(null, {}, true), 4 * UNE_MINUTE),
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

  private async reprendre(
    periodeMs: number | null,
    patient: { patientId?: string; chuId?: string } = {},
    avisSeulement = false,
  ): Promise<void> {
    try {
      const sortis = await this.sejours.find({
        where: {
          ...patient,
          statut: In(SORTIES),
          ...(periodeMs === null ? {} : { updatedAt: MoreThan(new Date(Date.now() - periodeMs)) }),
        },
      });
      await this.arreter(sortis, undefined, avisSeulement);
    } catch (e) {
      this.logger.warn(`Arrêt des soins après sortie : ${(e as Error).message}`);
    }
  }

  private async arreter(sortis: HospitalisationEpisodeEntity[], instant?: Date, avisSeulement = false): Promise<void> {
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
      await this.cloreAvis(sorties);
      if (avisSeulement) return;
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

  /** Avis demandés avant la sortie et toujours sans réponse : clôturés, datés de la sortie. */
  private async cloreAvis(sorties: { patientId: string; chuId: string; avant: string }[]): Promise<void> {
    for (const s of sorties) {
      try {
        const avant = new Date(s.avant);
        const r = await this.avis.update(
          { patientId: s.patientId, chuId: s.chuId, statut: In(AVIS_SANS_REPONSE), createdAt: LessThanOrEqual(avant) },
          { statut: StatutAvis.CLOTUREE, dateCloture: avant },
        );
        if (r.affected) this.logger.log(`${r.affected} avis sans réponse clôturé(s) à la sortie du patient ${s.patientId}`);
      } catch (e) {
        this.logger.warn(`Clôture des avis à reprendre au prochain contrôle : ${(e as Error).message}`);
      }
    }
  }
}
