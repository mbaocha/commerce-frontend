# Default Configuration

This directory contains default configuration files for the application.

## `defaults.ts`

Contains default values for:
- **Holidays**: Default holidays and special closures
- **Business Hours**: Default operating hours for each day of the week
- **Booking Rules**: Default booking constraints (earliest/latest booking times)

### Usage

```typescript
import { defaultConfig, getDefaultHolidays } from '@/config/defaults';

// Use default holidays
const holidays = getDefaultHolidays();

// Use full config
const businessHours = defaultConfig.businessHours;
```

### Modifying Defaults

To change the default holidays, business hours, or booking rules, edit the `defaults.ts` file. These values will be used when:

1. The application starts for the first time
2. API calls fail to load data
3. No data exists in the database

### Adding New Defaults

To add new default configuration:

1. Add the new property to the `DefaultConfig` interface
2. Add the default value to the `defaultConfig` object
3. Create a utility function if needed
4. Update components to use the new default
