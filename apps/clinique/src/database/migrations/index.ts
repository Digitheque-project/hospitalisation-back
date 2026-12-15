import { InitialSchema1718880000000 } from './1718880000000-InitialSchema';
import { CreateRapport1722000000000 } from './1722000000000-CreateRapport';
import { CreateAvis1723000000000 } from './1723000000000-CreateAvis';
import { AddTransfertChainage1724000000000 } from './1724000000000-AddTransfertChainage';
import { AvisWorkflowStandard1725000000000 } from './1725000000000-AvisWorkflowStandard';
import { AvisSignatureRepondeur1726000000000 } from './1726000000000-AvisSignatureRepondeur';
import { AvisExterne1727000000000 } from './1727000000000-AvisExterne';

export const migrations = [
  InitialSchema1718880000000,
  CreateRapport1722000000000,
  CreateAvis1723000000000,
  AddTransfertChainage1724000000000,
  AvisWorkflowStandard1725000000000,
  AvisSignatureRepondeur1726000000000,
  AvisExterne1727000000000,
];
