# Link

The project ships as four repos:

| Part | Repo | Latest release |
| ---- | ---- | -------------- |
| Dashboard + database **(this repo)** | [sp_dashboard](https://github.com/Korawit-chn/sp_dashboard) | [v2.5.9](https://github.com/Korawit-chn/sp_dashboard/tree/v2.5.9) |
| Pi sensor node | [sp_piSensor](https://github.com/Korawit-chn/sp_piSensor) | [v2.2.3](https://github.com/Korawit-chn/sp_piSensor/tree/v2.2.3) |
| Pi actuator node | [sp_piActuator](https://github.com/Korawit-chn/sp_piActuator) | [v1.2.5](https://github.com/Korawit-chn/sp_piActuator/tree/v1.2.5) |
| Shared Pi environment | [sp_piAll](https://github.com/Korawit-chn/sp_piAll) | [v1.0.5](https://github.com/Korawit-chn/sp_piAll/tree/v1.0.5) |

# Version
| Server | Sensor | Database |
| ------ | ------ | ------ |
| v2.0.0 | v2.0.0 | v2.0.0 |   
| v1.1.2 | v1.0.0 | v1.0.0 |
| v1.1.1 | v1.0.0 | v1.0.0 |
| v1.1.0 | v1.0.0 | v1.0.0 |

# Layout

One working folder, four repos. Each top-level folder is a place the code runs:

```
dashboard/          backend (Node, serves the frontend too), frontend, tools/   -> sp_dashboard
database/           schema, clear scripts, archive/                             -> sp_dashboard
pi/
  common/           every Pi: device agent, clock sync, pi_common/, requirements -> sp_piAll
  sensor/           dht22.py, C5A.py and their configs                          -> sp_piSensor
  actuator/         mist maker and fan clients and their configs                -> sp_piActuator
docs/               ERDs, sequence diagrams, design plans (not published)
INSTALL.md          PC and Pi install, in order                                 -> sp_dashboard
```

The Pi repos hold their folder's contents at the top level. On the Pi itself
there is no split: every part goes into one flat directory.

# Install

See [INSTALL.md](INSTALL.md).
