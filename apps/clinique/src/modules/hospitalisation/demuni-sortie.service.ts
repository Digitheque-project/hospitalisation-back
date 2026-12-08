import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Not, Repository } from 'typeorm';
import { buildInternalAuthHeader } from '../../common/internal-auth.util';
import { accueilEndpoint } from '../../config/accueil-api.config';
import { DemandeEntity, StatutDemande } from '../../domain/entities/demande.entity';
import { HospitalisationEpisodeEntity, StatutHospitalisation } from '../../domain/entities/hospitalisation-episode.entity';

const UNE_MINUTE = 60_000;
const LIBELLES: Partial<Record<StatutHospitalisation, string>> = {
  [StatutHospitalisation.SORTIE]: 'Sortie du patient',
  [StatutHospitalisation.DECEDE]: 'Décès du patient',
  [StatutHospitalisation.EVADE]: 'Évasion du patient',
  [StatutHospitalisation.TRANSFERE]: 'Transfert sans admission',
};

/**
 * Patient démuni : le CHU paie pendant l'hospitalisation seulement. La période,
 * tenue par acceuil-back, est fermée ici dès que le patient n'a plus de séjour.
 * Un transfert interne en attente d'acceptation n'est pas une sortie.
 * Un contrôle horaire rattrape une fermeture manquée (Accueil injoignable).
 */
@Injectable()
export class DemuniSortieService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(DemuniSortieService.name);
  private readonly minuteries: NodeJS.Timeout[] = [];

  constructor(
    @InjectRepository(HospitalisationEpisodeEntity)
    private readonly sejours: Repository<HospitalisationEpisodeEntity>,
    @InjectRepository(DemandeEntity)
    private readonly demandes: Repository<DemandeEntity>,
  ) {}

  onApplicationBootstrap() {
    this.minuteries.push(
      setTimeout(() => void this.controler(), 2 * UNE_MINUTE),
      setInterval(() => void this.controler(), 60 * UNE_MINUTE),
    );
    this.minuteries.forEach((m) => m.unref());
  }

  onModuleDestroy() {
    this.minuteries.forEach((m) => clearTimeout(m));
  }

  /**
   * Après une sortie ou un transfert refusé. Ne lève jamais d'erreur et ne doit
   * pas être attendu : la sortie du patient ne dépend pas de l'Accueil.
   */
  async apresSortie(patientId: string, chuId: string): Promise<void> {
    try {
      await this.fermerSiSorti(patientId, chuId);
    } catch (e) {
      this.logger.warn(`Fin de prise en charge « démuni » à reprendre au prochain contrôle : ${(e as Error).message}`);
    }
  }

  async controler(): Promise<void> {
    try {
      const ouvertes = (await this.accueil('/patients/demunis/en-cours')) as { patientId: string; chuId: string }[];
      for (const p of ouvertes) {
        // Clôture toute récente : la demande de transfert se crée juste après.
        await this.fermerSiSorti(p.patientId, p.chuId, 10 * UNE_MINUTE).catch((e) =>
          this.logger.warn(`Contrôle d'un patient démuni : ${(e as Error).message}`),
        );
      }
    } catch (e) {
      this.logger.warn(`Contrôle des patients démunis : ${(e as Error).message}`);
    }
  }

  private async fermerSiSorti(patientId: string, chuId: string, delaiMs = 0): Promise<void> {
    const liste = await this.sejours.find({ where: { patientId, chuId }, order: { updatedAt: 'DESC' } });
    // Aucun séjour connu : mauvaise base ou données absentes, ne rien conclure.
    if (!liste.length) return;
    if (liste.some((s) => [StatutHospitalisation.ADMIS, StatutHospitalisation.EN_COURS].includes(s.statut))) return;
    if (delaiMs && Date.now() - liste[0].updatedAt.getTime() < delaiMs) return;
    const transfert = await this.demandes.count({
      where: { patientId, chuId, episodeSourceId: Not(IsNull()), statut: In([StatutDemande.EN_ATTENTE, StatutDemande.CONSULTEE]) },
    });
    if (transfert) return;
    const r = (await this.accueil(`/patients/${encodeURIComponent(patientId)}/demuni/fin?chuId=${encodeURIComponent(chuId)}`, {
      motif: LIBELLES[liste[0].statut] ?? 'Sortie du patient',
    })) as { termine?: boolean };
    if (r?.termine) this.logger.log('Prise en charge « démuni » terminée : le patient n’est plus hospitalisé');
  }

  private async accueil(chemin: string, corps?: unknown): Promise<unknown> {
    const r = await fetch(accueilEndpoint(chemin), {
      method: corps ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', ...buildInternalAuthHeader() },
      body: corps ? JSON.stringify(corps) : undefined,
      signal: AbortSignal.timeout(UNE_MINUTE),
    });
    if (!r.ok) throw new Error(`Accueil HTTP ${r.status}`);
    return r.json();
  }
}
