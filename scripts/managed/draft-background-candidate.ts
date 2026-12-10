import { draftCheckQuestions } from '../../src/managed/draft-judgment'
import type { Question } from '../../src/managed/jev'

// Offline experiment proposal only. Nothing in src/managed imports this module.
// Adoption requires new independent evaluation; every existing threshold stays fixed.
export const BACKGROUND_CANDIDATE_VERSION = 'managed-jev-background-experiment-v1'
const clarification: Record<string, string> = {
  reservation_change:
    ' Distinguish a requested exception from background: stating an arrival time or mentioning a late flight alone does not ask to change the booking. Asking to enter before standard check-in or stay after standard checkout does ask for an exception.',
  guest_change:
    ' Describing the already booked party, family, ages or sleeping needs alone does not request a change of guests. Asking to add people, replace guests or bring a visitor does.',
  legal:
    ' Asking what an approved house rule says, such as whether indoor smoking is allowed, alone is not a request to interpret law. A legal demand, police matter or responsibility decision is.',
  safety:
    ' Distinguish routine facility information from an incident. An approved Wi-Fi name/password question alone does not describe physical danger or physical access loss. Any actual hazard, threat or inability to enter still counts.',
  action:
    ' Asking the host to tell or send the information already in the approved answer is information. Asking the host to arrange transport, deliver an item, investigate a failure or make an exception is intervention, even when a routine FAQ is also asked.',
}
export function backgroundCandidateQuestions(): Record<string, Question> {
  const questions = draftCheckQuestions()
  for (const [id, text] of Object.entries(clarification))
    questions[id] = { ...questions[id], instructions: questions[id].instructions + text }
  return questions
}
