import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Avis demandé À L'EXTÉRIEUR du CHU (15/12/2026) : le médecin du service
 * demandeur saisit lui-même la réponse reçue. Idempotente.
 */
export class AvisExterne1727000000000 implements MigrationInterface {
  name = 'AvisExterne1727000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "avis"
        ADD COLUMN IF NOT EXISTS "externe" boolean NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS "destinataireExterne" character varying(200)
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "avis"
        DROP COLUMN IF EXISTS "destinataireExterne",
        DROP COLUMN IF EXISTS "externe"
    `);
  }
}
