"""Synthetic scenarios from the 0.3.3 offline simulator."""
from datetime import datetime, timedelta, timezone
from uuid import uuid4

from persona.affinity import Appraisal
from persona.emotions import Companion, TOPICS
from persona.persona_core import defaults


PEOPLE=defaults()
EXAMPLES={
"compare":("Я сравнил два снаряда с одной дистанции.","Я перепроверил цифры на двух одинаковых мишенях."),
"try":("Я испытал новый порядок покупки на тренировке.","Я опробовал непривычную сборку в тренировочном матче."),
"rescue":("Я помог новичку освоить управление героем.","Я задержался после игры и помог напарнику с экипировкой."),
"choose":("Я выбрал маршрут и повёл отряд.","Я сам выбрал позицию и взял ответственность за решение."),
"improvise":("Я собрал фонарь из оставшихся деталей.","Я придумал, как перекрыть проход парой пустых ящиков."),
"joke":("Я пошутил про кубики за игровым столом.","Я рассмешил друзей шуткой о нашей удачливой бочке.")
}


def example(person,score,topic,past,scene,minutes,vote):
    t=datetime(2027,1,1,12,tzinfo=timezone.utc)
    clock=lambda:t
    p=PEOPLE[person]
    actor=Companion(p,score,clock=clock,memory=True)
    tag=TOPICS[topic][0]
    old,new=EXAMPLES[topic]
    if past:
        # A previous validated memory belongs to the initial snapshot.
        prior=Companion(p,score,clock=clock,memory=True)
        prior.finish(prior.event("done",uuid4(),text=old),thread=uuid4(),topic=topic,
                     appraisal=Appraisal(tag,.96,old))
        assert bool(prior.episodes)==bool(p["values"][tag])
        actor.restore_episodes(prior.episodes)
    t+=timedelta(days=1)
    if scene!="ordinary":
        actor.scene(uuid4(),scene)
    t+=timedelta(minutes=minutes)
    thread=uuid4()
    key=uuid4()
    actor.finish(actor.event("done",key,text="Что предложишь?"),thread=thread,reply_focus=tag)
    status=actor.feedback(actor.event(vote,key)) if vote!="none" else "none"
    before=actor.view(thread,topic=topic,mode="game",initiative_enabled=True,touch_enabled=True)
    assert actor.state.score==score
    final=actor.finish(actor.event("done",uuid4(),text=new),thread=thread,topic=topic,
                       related_answer_id=key,appraisal=Appraisal(tag,.95,new),mode="game")
    entry=actor.state.accepted
    assert entry
    assert final-score in (0,1,2)
    return [before["mood"],round(before["valence"],4),before["reference"],status,
            final-score,bool(entry.support),actor.mood()[0],before["policy"]["initiative"],
            len(actor.episodes),before["policy"]["touch"],before["policy"]["waiting"]]
