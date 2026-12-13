import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { HospitalisationController } from './hospitalisation.controller';
import { ChambreEntity } from '../../domain/entities/chambre.entity';
import { HospitalisationEpisodeEntity } from '../../domain/entities/hospitalisation-episode.entity';
import { DemandeEntity } from '../../domain/entities/demande.entity';
import { LitEntity } from '../../domain/entities/lit.entity';
import { AvisEntity } from '../../domain/entities/avis.entity';
import { HospitalisationResolver } from './hospitalisation.resolver';
import { HospitalisationService } from './hospitalisation.service';
import { DemuniSortieService } from './demuni-sortie.service';
import { SoinsSortieService } from './soins-sortie.service';
import { AccueilApiModule } from '../../infrastructure/http-clients/accueil-api.module';
import { DossierPatientApiModule } from '../../infrastructure/http-clients/dossier-patient-api.module';
import { KafkaModule } from '../../infrastructure/kafka/kafka.module';
import { NotificationApiModule } from '../../infrastructure/http-clients/notification-api.module';

@Module({
  imports: [
    AccueilApiModule,
    DossierPatientApiModule,
    KafkaModule,
    NotificationApiModule,
    TypeOrmModule.forFeature([HospitalisationEpisodeEntity, LitEntity, ChambreEntity, DemandeEntity, AvisEntity]),
  ],
  controllers: [HospitalisationController],
  providers: [HospitalisationService, HospitalisationResolver, DemuniSortieService, SoinsSortieService],
  exports: [HospitalisationService, DemuniSortieService],
})
export class HospitalisationModule {}
