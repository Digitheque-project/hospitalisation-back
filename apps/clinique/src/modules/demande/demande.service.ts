import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { FindOptionsWhere, In, IsNull, LessThanOrEqual, MoreThanOrEqual, Repository } from "typeorm";
import {
  DemandeEntity,
  StatutDemande,
} from "../../domain/entities/demande.entity";
import { HospitalisationEpisodeEntity } from "../../domain/entities/hospitalisation-episode.entity";
import {
  CreateDemandeDto,
  UpdateDemandeDto,
  DemandeQuery,
} from "./demande.dto";
import { buildEpisodeId } from "../../common/utils/ids";
import { ServiceChuApiService } from "../../infrastructure/http-clients/service-chu-api.service";
import { NotificationApiService } from "../../infrastructure/http-clients/notification-api.service";
import { HospitalisationService } from "../hospitalisation/hospitalisation.service";
import { DemuniSortieService } from "../hospitalisation/demuni-sortie.service";

/**
 * Service des Urgences : une demande qui lui est adressee est acceptee d'office
 * (admission directe, attribution de lit sans etape Accepter / Refuser).
 * Reconnu a son nom dans le referentiel des services ("Urgence", "Urgences"...).
 */
export function estServiceUrgences(nom: string | null | undefined): boolean {
  return /urgen/i.test(nom ?? "");
}

/** Reponse du PATCH quand la demande est acceptee : la demande + l'episode cree/retrouve. */
export type DemandeUpdateResult = DemandeEntity & {
  episode?: HospitalisationEpisodeEntity | null;
};

@Injectable()
export class DemandeService {
  constructor(
    @InjectRepository(DemandeEntity)
    private readonly demandeRepository: Repository<DemandeEntity>,
    private readonly serviceChuApi: ServiceChuApiService,
    private readonly notificationApi: NotificationApiService,
    private readonly hospitalisationService: HospitalisationService,
    private readonly demuniSortie: DemuniSortieService,
  ) {}

  async create(input: CreateDemandeDto): Promise<DemandeEntity> {
    // Idempotence inter-services : une relance ORL ne doit pas creer une seconde
    // demande tant que la premiere est encore en attente de traitement.
    const existingPending = await this.demandeRepository.findOne({
      where: {
        patientId: input.patientId,
        serviceIdSource: input.serviceIdSource,
        serviceIdDest: input.serviceIdDest,
        chuId: input.chuId,
        statut: In([StatutDemande.EN_ATTENTE, StatutDemande.CONSULTEE]),
      },
      order: { createdAt: "DESC" },
    });
    if (existingPending && !(await this.estDejaServie(existingPending))) {
      const motif = input.motif;
      const infoComplementaire = input.infoComplementaire ?? null;
      if (existingPending.motif === motif && existingPending.infoComplementaire === infoComplementaire) {
        return existingPending;
      }
      // Nouvelle demande pour le meme patient avant toute reponse : elle remplace
      // l'ancienne, sinon le service verrait un motif qui n'est plus le bon.
      await this.demandeRepository.update(existingPending.id, {
        motif,
        infoComplementaire,
        episodeSourceId: input.episodeSourceId ?? existingPending.episodeSourceId ?? null,
        createdBy: input.createdBy,
        createdAt: new Date(),
        statut: StatutDemande.EN_ATTENTE,
      });
      const remplacee = await this.findById(existingPending.id);
      await this.notifierNouvelleDemande(remplacee);
      return remplacee;
    }

    // Le service destination n'est pas porte par le token : on le valide
    // via le service CHU externe (via GATEWAY_URL).
    const destination = await this.serviceChuApi.getServiceById(
      input.serviceIdDest,
    );
    if (destination.chuId && destination.chuId !== input.chuId) {
      throw new BadRequestException(
        "Le service destination ne correspond pas au CHU de la demande",
      );
    }

    const entity = this.demandeRepository.create({
      id: buildEpisodeId({
        chuId: input.chuId,
        dateAdmission: new Date(),
      }),
      motif: input.motif,
      patientId: input.patientId,
      serviceIdSource: input.serviceIdSource,
      serviceIdDest: input.serviceIdDest,
      chuId: input.chuId,
      statut: StatutDemande.EN_ATTENTE,
      infoComplementaire: input.infoComplementaire ?? null,
      // Renseigne uniquement pour une demande generee par un transfert interne.
      episodeSourceId: input.episodeSourceId ?? null,
      createdBy: input.createdBy,
      // Meme horloge que les sejours, auxquels la demande est comparee.
      createdAt: new Date(),
    });

    const saved = await this.demandeRepository.save(entity);

    // Urgences : pas d'etape Accepter / Refuser, le patient passe directement en
    // attente d'attribution de lit. Si l'acceptation automatique echoue, la demande
    // reste EN_ATTENTE et suit le circuit normal (notification ci-dessous).
    if (estServiceUrgences(destination.name)) {
      const acceptee = await this.accepterAutomatiquement(saved);
      if (acceptee) return acceptee;
    }

    await this.notifierNouvelleDemande(saved);
    return saved;
  }

  private async notifierNouvelleDemande(saved: DemandeEntity): Promise<void> {
    // Un transfert interne est annonce comme tel (et non comme une simple demande).
    const estTransfert = !!saved.episodeSourceId;

    await this.notificationApi.sendToService({
      serviceId: saved.serviceIdDest,
      title: estTransfert
        ? "Transfert entrant"
        : "Nouvelle demande d'hospitalisation",
      message: estTransfert
        ? `Le patient ${saved.patientId} vous est transfere par un autre service.`
        : `Une demande pour le patient ${saved.patientId} nécessite votre attention.`,
      type: estTransfert ? "transfert_entrant" : "demande_created",
      source: "hospitalisation-back",
      data: {
        demandeId: saved.id,
        patientId: saved.patientId,
        serviceIdSource: saved.serviceIdSource,
        serviceIdDest: saved.serviceIdDest,
        statut: saved.statut,
        motif: saved.motif,
        episodeSourceId: saved.episodeSourceId ?? null,
      },
    });
  }

  /**
   * Demande restee « en attente » alors que son hospitalisation a eu lieu :
   * sejour commence apres elle dans le service, ou patient heberge ailleurs
   * a la demande de ce service (ORL -> Chirurgie). Elle ne doit plus servir.
   */
  private async estDejaServie(demande: DemandeEntity): Promise<boolean> {
    const { patientId, chuId, serviceIdDest, createdAt } = demande;
    if (await this.hospitalisationService.aEuSejourDepuis(patientId, serviceIdDest, chuId, createdAt)) {
      return true;
    }
    return (
      (await this.demandeRepository.count({
        where: {
          patientId,
          chuId,
          serviceIdSource: serviceIdDest,
          episodeSourceId: IsNull(),
          statut: StatutDemande.ACCEPTE,
          createdAt: MoreThanOrEqual(createdAt),
        },
      })) > 0
    );
  }

  /**
   * Acceptation automatique d'une demande adressee aux Urgences : meme chemin
   * que l'acceptation manuelle (update -> episode cree, demande ACCEPTE,
   * notification demande_accepted au service source), puis le service des
   * Urgences est prevenu qu'un patient attend un lit. Renvoie null si
   * l'acceptation echoue : la demande reste alors EN_ATTENTE.
   */
  private async accepterAutomatiquement(
    demande: DemandeEntity,
  ): Promise<DemandeUpdateResult | null> {
    let acceptee: DemandeUpdateResult;
    try {
      acceptee = await this.update(
        demande.id,
        { statut: StatutDemande.ACCEPTE, updatedBy: demande.createdBy },
        demande.chuId,
      );
    } catch (error) {
      console.error(
        "[DemandeService] Acceptation automatique (Urgences) impossible, demande laissee en attente :",
        error,
      );
      return null;
    }

    // Best-effort : la demande est deja acceptee et l'episode cree.
    try {
      await this.notificationApi.sendToService({
        serviceId: demande.serviceIdDest,
        title: "Nouveau patient en attente de lit",
        message: `Le patient ${demande.patientId} est admis aux Urgences et attend l'attribution d'un lit.`,
        type: "hospitalisation_en_attente_lit",
        source: "hospitalisation-back",
        data: {
          demandeId: acceptee.id,
          episodeId: acceptee.episode?.id ?? null,
          patientId: demande.patientId,
          serviceIdSource: demande.serviceIdSource,
          serviceIdDest: demande.serviceIdDest,
          motif: demande.motif,
          admissionDirecte: true,
        },
      });
    } catch (error) {
      console.error(
        "[DemandeService] Notification d'attente de lit (Urgences) echouee :",
        error,
      );
    }
    return acceptee;
  }

  async findById(id: string, chuId?: string): Promise<DemandeEntity> {
    const where: FindOptionsWhere<DemandeEntity> = chuId
      ? { id, chuId }
      : { id };
    const demande = await this.demandeRepository.findOne({ where });
    if (!demande) {
      throw new NotFoundException("Demande introuvable");
    }
    return demande;
  }

  async findAll(query: DemandeQuery): Promise<DemandeEntity[]> {
    const where: FindOptionsWhere<DemandeEntity> = {};
    if (query.chuId) {
      where.chuId = query.chuId;
    }
    if (query.serviceIdSource) {
      where.serviceIdSource = query.serviceIdSource;
    }
    if (query.serviceIdDest) {
      where.serviceIdDest = query.serviceIdDest;
    }
    if (query.patientId) {
      where.patientId = query.patientId;
    }
    if (query.statut) {
      where.statut = query.statut;
    }

    return this.demandeRepository.find({
      where,
      order: { createdAt: "DESC" },
    });
  }

  /**
   * Marque comme CONSULTEE toutes les demandes encore EN_ATTENTE d'un service
   * destination. Etat PARTAGE (persiste) : une fois consultees, elles ne
   * comptent plus dans le badge "non lues", pour TOUS les utilisateurs du
   * service, tout en restant traitables (Accepter / Refuser).
   *
   * Emet en TEMPS REEL un evenement 'demande_consulted' vers la room du service
   * (via le service de notifications), afin que le badge des autres utilisateurs
   * connectes se mette a jour instantanement, SANS polling cote front.
   */
  async marquerConsultees(
    serviceIdDest: string,
    chuId: string,
  ): Promise<{ updated: number }> {
    const result = await this.demandeRepository.update(
      { serviceIdDest, chuId, statut: StatutDemande.EN_ATTENTE },
      { statut: StatutDemande.CONSULTEE },
    );
    const updated = result.affected ?? 0;

    if (updated > 0) {
      // Best-effort : l'echec de la notification ne doit pas faire echouer le
      // marquage (l'etat est deja persiste en base).
      try {
        await this.notificationApi.sendToService({
          serviceId: serviceIdDest,
          title: "Demandes consultees",
          message: "Les demandes en attente ont ete consultees.",
          type: "demande_consulted",
          source: "hospitalisation-back",
          data: {
            serviceIdDest,
            chuId,
            updated,
          },
        });
      } catch (error) {
        console.error(
          "[DemandeService] Echec notification demande_consulted:",
          error,
        );
      }
    }

    return { updated };
  }

  async update(
    id: string,
    input: UpdateDemandeDto,
    chuId?: string,
  ): Promise<DemandeUpdateResult> {
    const demande = await this.findById(id, chuId);

    // L'acceptation cree l'episode d'hospitalisation AVANT de persister le statut :
    // si la creation echoue (patient inconnu a l'accueil, service indisponible...),
    // la demande reste EN_ATTENTE et reste visible/retraitable dans les notifications.
    // Idempotent : re-accepter une demande deja ACCEPTE sans episode actif le recree.
    let episode: HospitalisationEpisodeEntity | null = null;
    if (input.statut === StatutDemande.ACCEPTE) {
      episode = await this.hospitalisationService.findActiveEpisode(
        demande.patientId,
        demande.serviceIdDest,
        demande.chuId,
      );
      // Deja acceptee et patient sorti depuis : ne pas rouvrir une ancienne
      // hospitalisation (avec son ancien motif). Il faut une nouvelle demande.
      if (
        !episode &&
        demande.statut === StatutDemande.ACCEPTE &&
        (await this.hospitalisationService.aEuSejourDepuis(
          demande.patientId,
          demande.serviceIdDest,
          demande.chuId,
          demande.createdAt,
          true,
        ))
      ) {
        throw new ConflictException(
          "Cette hospitalisation est terminée. Faites une nouvelle demande pour ce patient.",
        );
      }
      if (!episode) {
        episode = await this.hospitalisationService.createEpisode(
          {
            patientId: demande.patientId,
            serviceIdDest: demande.serviceIdDest,
            serviceIdSource: demande.serviceIdSource,
            chuId: demande.chuId,
            motifAdmission: input.motif ?? demande.motif,
            // Transfert interne : on chaine l'episode d'arrivee a l'episode source
            // afin de conserver la continuite du parcours patient.
            episodePrecedentId: demande.episodeSourceId ?? null,
            createdBy: input.updatedBy,
          },
          demande.chuId,
          // L'acceptation d'une demande envoie deja ses propres notifications
          // (demande_accepted): on evite une double notification en attente de lit.
          { notifyServiceConcerne: false },
        );
      }
    }

    if (input.motif !== undefined) {
      demande.motif = input.motif;
    }
    if (input.statut !== undefined) {
      demande.statut = input.statut;
    }
    if (input.infoComplementaire !== undefined) {
      demande.infoComplementaire = input.infoComplementaire;
    }
    if (input.motifRefus !== undefined) {
      demande.motifRefus = input.motifRefus;
    }
    demande.updatedBy = input.updatedBy;

    const saved: DemandeUpdateResult =
      await this.demandeRepository.save(demande);
    if (episode) {
      saved.episode = episode;
      // Hebergement (ORL -> Chirurgie) : la demande recue par le service
      // demandeur est satisfaite, elle ne doit plus rester « en attente ».
      if (!demande.episodeSourceId) {
        await this.demandeRepository.update(
          {
            patientId: demande.patientId,
            chuId: demande.chuId,
            serviceIdDest: demande.serviceIdSource,
            episodeSourceId: IsNull(),
            statut: In([StatutDemande.EN_ATTENTE, StatutDemande.CONSULTEE]),
            createdAt: LessThanOrEqual(demande.createdAt),
          },
          { statut: StatutDemande.ACCEPTE, updatedBy: input.updatedBy },
        );
      }
    }

    if (input.statut === StatutDemande.ACCEPTE) {
      await this.notificationApi.sendToService({
        serviceId: demande.serviceIdSource,
        title: "Demande d'hospitalisation acceptée",
        message: `Votre demande pour le patient ${demande.patientId} a été acceptée par le service de destination.`,
        type: "demande_accepted",
        source: "hospitalisation-back",
        data: {
          demandeId: saved.id,
          patientId: saved.patientId,
          serviceIdSource: demande.serviceIdSource,
          serviceIdDest: demande.serviceIdDest,
          statut: saved.statut,
          episodeId: episode?.id ?? null,
          episode: episode
            ? {
                id: episode.id,
                patientId: episode.patientId,
                serviceIdSource: episode.serviceIdSource,
                serviceIdDest: episode.serviceIdDest,
                chuId: episode.chuId,
                statut: episode.statut,
              }
            : null,
        },
      });
    }

    if (input.statut === StatutDemande.REFUSE) {
      await this.notificationApi.sendToService({
        serviceId: demande.serviceIdSource,
        title: "Demande d'hospitalisation refusée",
        message: `Votre demande pour le patient ${demande.patientId} a été refusée.${input.motifRefus ? ` Motif : ${input.motifRefus}` : ""}`,
        type: "demande_refused",
        source: "hospitalisation-back",
        data: {
          demandeId: saved.id,
          patientId: saved.patientId,
          serviceIdSource: demande.serviceIdSource,
          serviceIdDest: demande.serviceIdDest,
          statut: saved.statut,
          motifRefus: input.motifRefus ?? null,
        },
      });
      // Transfert interne refusé : le patient n'a plus de séjour en cours.
      if (demande.episodeSourceId) {
        void this.demuniSortie.apresSortie(demande.patientId, demande.chuId);
      }
    }

    return saved;
  }

  async delete(id: string, chuId?: string): Promise<void> {
    const demande = await this.findById(id, chuId);
    await this.demandeRepository.remove(demande);
  }
}
