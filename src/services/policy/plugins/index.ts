/**
 * Policy Plugins Index
 * 
 * Registers all policy plugins with the PolicyEngine.
 * Add new business-specific plugins here.
 */

import { policyEngine } from '../PolicyEngine';
import { defaultPolicyPlugin } from './DefaultPolicyPlugin';
import { hotelPolicyPlugin } from './HotelPolicyPlugin';
import { salonPolicyPlugin } from './SalonPolicyPlugin';

// Register all plugins
policyEngine.registerPlugin(defaultPolicyPlugin);
policyEngine.registerPlugin(hotelPolicyPlugin);
policyEngine.registerPlugin(salonPolicyPlugin);

// Export for convenience
export {
  defaultPolicyPlugin,
  hotelPolicyPlugin,
  salonPolicyPlugin,
};

